const waitForStartup = require('./wait-for-startup.cjs')

// Real Chromium beforeunload, intercepted native dialogs, scratch profiles only.
module.exports = async req => {
  const { app, Menu, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || !globalThis.__prompts) throw Error('Requires the patched isolated runner')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one empty window')
  const [win] = Object.keys(initial.windows)
  const spaceId = initial.windows[win].activeSpaceId
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async read => {
    for (let n = 0; n < 100; n++) {
      const result = await read(await state())
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out ' + read)
  }
  const server = req('node:http').createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    if (request.url === '/frame') return response.end('<!doctype html><title>Bulk close</title><iframe style="position:fixed;inset:0" src="http://localhost:' + server.address().port + '/editor"></iframe>')
    response.end('<!doctype html><title>Bulk close</title><textarea style="position:fixed;inset:0"></textarea>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const add = async (path, first = false) => {
    const id = await invoke('tab.new', { url: base + path })
    const loaded = s => {
      const page = webContents.fromId(s.tabs[id].webContentsId ?? -1)
      return page && !page.isLoading() && page.getURL() === base + path && page.getTitle() === 'Bulk close' && page
    }
    const wc = first ? await waitForStartup(path, async () => loaded(await state())) : await until(loaded)
    return { id, wc }
  }
  const edit = async wc => {
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x: 32, y: 32, clickCount: 1, button: 'left' })
    await until(() => wc.executeJavaScript('navigator.userActivation.hasBeenActive && document.activeElement.tagName === "TEXTAREA"'))
    await wc.insertText('unsaved draft')
    await wc.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())')
  }
  const saved = async ({ wc, id }) => !wc.isDestroyed() && (await state()).tabs[id]?.webContentsId === wc.id &&
    wc.executeJavaScript('document.querySelector("textarea").value === "unsaved draft"')
  const closed = ({ wc, id }, s) => wc.isDestroyed() && !s.tabs[id] && s.archive.filter(a => a.reopen?.id === id).length === 1
  const promptCount = () => globalThis.__prompts.filter(p => p.message === 'Close this tab?').length
  const original = globalThis.__answer
  const popup = Menu.prototype.popup
  const menu = async (name, payload, label) => {
    let item
    const capture = function (opts) {
      item = this.items.find(i => i.label === label)
      opts?.callback?.()
    }
    Menu.prototype.popup = capture
    if (Menu.prototype.popup !== capture) throw Error('Unable to intercept the native menu')
    await invoke(name, payload)
    if (!item?.enabled) throw Error('Expected ' + label)
    return item
  }
  const checks = {}
  try {
    const first = await add('/protect', true)
    await edit(first.wc)
    globalThis.__answer = 1
    await invoke('tab.close', { tabId: first.id })
    checks.singleCancel = promptCount() === 1 && await saved(first)
    const quiet = await add('/quiet')
    checks.noGesture = await quiet.wc.executeJavaScript('window.onbeforeunload = event => event.preventDefault(); !navigator.userActivation.hasBeenActive')
    const second = await add('/protect-again')
    await edit(second.wc)
    const other = await add('/background')
    await invoke('tab.activate', { tabId: second.id })
    await invoke('tab.clearToday', { spaceId })
    const partial = await state()
    checks.bulkPrompts = promptCount() === 3
    checks.bulkCancel = await saved(first) && await saved(second)
    checks.keepFocus = partial.windows[win].focusedTabId === second.id
    checks.archiveApproved = closed(quiet, partial) && closed(other, partial) && partial.archive.length === 2
    if (checks.bulkCancel) {
      await invoke('tab.undo')
      const undone = await state()
      checks.undoTogether = !!undone.tabs[quiet.id] && !!undone.tabs[other.id] && !undone.archive.length && await saved(first) && await saved(second)
      await invoke('tab.redo')
      const redone = await state()
      checks.redoTogether = closed(quiet, redone) && closed(other, redone) && await saved(first) && await saved(second)
      globalThis.__answer = 0
      await invoke('tab.clearToday', { spaceId })
      const cleared = await state()
      checks.confirm = promptCount() === 5 && closed(first, cleared) && closed(second, cleared) && !Object.keys(cleared.tabs).length && !cleared.windows[win].focusedTabId
      await invoke('tab.undo')
      const restored = await state()
      checks.undoAccepted = !!restored.tabs[first.id] && !!restored.tabs[second.id] && !restored.tabs[quiet.id] && !restored.tabs[other.id]
    }
    const anchor = await add('/anchor')
    const stale = await menu('tab.menu', { tabId: anchor.id }, 'Archive Tabs Below')
    await invoke('tab.close', { tabId: anchor.id })
    const untouched = await add('/untouched')
    stale.click()
    await wait(300)
    checks.staleMenu = !untouched.wc.isDestroyed() && !!(await state()).tabs[untouched.id]

    const target = await invoke('space.new', { name: 'Other space' })
    const sentinel = await add('/other-space')
    await invoke('space.activate', { spaceId })
    const moving = await add('/moving')
    const movedMenu = await menu('tab.menu', { tabId: moving.id }, 'Archive Tabs Below')
    await invoke('tab.moveToSpace', { tabId: moving.id, spaceId: target })
    movedMenu.click()
    await wait(300)
    checks.staleMovedAnchor = !sentinel.wc.isDestroyed() && !!(await state()).tabs[sentinel.id]

    const left = await add('/left')
    const right = await add('/right')
    await invoke('split.add', { tabId: left.id, withTabId: right.id })
    const removed = (await state()).tabs[left.id].splitId
    const removedMenu = await menu('split.menu', { splitId: removed }, 'Archive Item')
    await invoke('split.remove', { tabId: right.id })
    removedMenu.click()
    await wait(300)
    checks.staleSplit = !left.wc.isDestroyed() && !right.wc.isDestroyed()
    if (checks.staleSplit) {
      const extra = await add('/extra-pane')
      await invoke('split.add', { tabId: left.id, withTabId: right.id })
      const original = (await state()).tabs[left.id].splitId
      const changed = await menu('split.menu', { splitId: original }, 'Archive Item')
      await invoke('split.add', { tabId: left.id, withTabId: extra.id })
      changed.click()
      await wait(300)
      checks.changedSplit = [left, right, extra].every(({ wc }) => !wc.isDestroyed())
    }
    const reordered = await add('/reordered')
    const above = await add('/above')
    const sorted = await menu('tab.menu', { tabId: reordered.id }, 'Archive Tabs Below')
    await invoke('tab.move', { tabId: reordered.id, location: 'today', spaceId, folderId: null, index: 0 })
    sorted.click()
    await wait(300)
    checks.staleReorder = !above.wc.isDestroyed()

    globalThis.__answer = 1
    const draft = await add('/split-draft')
    await edit(draft.wc)
    const sibling = await add('/split-quiet')
    await invoke('split.add', { tabId: draft.id, withTabId: sibling.id })
    const splitId = (await state()).tabs[draft.id].splitId
    const archive = await menu('split.menu', { splitId }, 'Archive Item')
    const before = promptCount()
    archive.click()
    const after = await until(s => closed(sibling, s) && s)
    checks.splitCancel = promptCount() === before + 1 && await saved(draft)
    checks.splitUnwrap = !after.splits[splitId] && !after.tabs[draft.id]?.splitId && after.windows[win].focusedTabId === draft.id
    if (checks.splitCancel) {
      await invoke('tab.undo')
      const split = (await state()).splits[splitId]
      checks.splitUndo = split?.tabIds.join() === [draft.id, sibling.id].join() && await saved(draft)
    }

    await invoke('space.new', { name: 'Split order' })
    const tail = await add('/tail')
    const lower = await add('/lower')
    const boundary = await add('/boundary')
    const upper = await add('/upper')
    await invoke('split.add', { tabId: upper.id, withTabId: lower.id })
    const group = (await state()).tabs[upper.id].splitId
    const below = await menu('tab.menu', { tabId: boundary.id }, 'Archive Tabs Below')
    below.click()
    const archived = await until(s => closed(tail, s) && s)
    checks.preserveSplitAbove = !!archived.splits[group] && !!archived.tabs[lower.id] && !!archived.tabs[upper.id] && !!archived.tabs[boundary.id]
    if (checks.preserveSplitAbove) {
      const belowSplit = await menu('split.menu', { splitId: group }, 'Archive Tabs Below')
      belowSplit.click()
      await until(s => closed(boundary, s))
      checks.belowVisibleSplit = !upper.wc.isDestroyed() && !lower.wc.isDestroyed()
    }
    await invoke('space.new', { name: 'Multiple selection' })
    const protectedPage = await add('/multi-draft')
    await edit(protectedPage.wc)
    const unprotected = await add('/multi-quiet')
    const older = await add('/older')
    const newer = await add('/newer')
    const both = { tabIds: [older.id, newer.id] }
    const selectedBelow = await menu('tabs.menu', both, 'Archive Tabs Below')
    const count = promptCount()
    selectedBelow.click()
    await until(s => closed(unprotected, s))
    checks.multiBelow = promptCount() === count + 1 && await saved(protectedPage) && !older.wc.isDestroyed() && !newer.wc.isDestroyed()
    const selected = await menu('tabs.menu', { tabIds: [protectedPage.id, newer.id] }, 'Archive Tabs')
    selected.click()
    await until(s => closed(newer, s))
    checks.multiSelected = promptCount() === count + 2 && await saved(protectedPage) && !older.wc.isDestroyed()
    const framed = await add('/frame')
    const editor = framed.wc.mainFrame.frames.find(frame => frame.url.endsWith('/editor'))
    if (!editor) throw Error('Expected embedded editor')
    // Route input to an out-of-process frame, which does not emit top-level input-event.
    const cdp = framed.wc.debugger
    cdp.attach('1.3')
    try {
      await until(async () => {
        if (await editor.executeJavaScript('navigator.userActivation.hasBeenActive && document.activeElement.tagName === "TEXTAREA"')) return true
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await cdp.sendCommand('Input.dispatchMouseEvent', { type, x: 32, y: 32, clickCount: 1, button: 'left' })
      })
      await cdp.sendCommand('Input.insertText', { text: 'unsaved draft' })
      await editor.executeJavaScript('void (window.onbeforeunload = event => event.preventDefault())')
    } finally {
      cdp.detach()
    }
    const framePrompts = promptCount()
    await invoke('tab.close', { tabId: framed.id })
    checks.frameCancel = promptCount() === framePrompts + 1 && !framed.wc.isDestroyed() && await editor.executeJavaScript('document.querySelector("textarea").value === "unsaved draft"')
    return { checks, prompts: promptCount(), failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Menu.prototype.popup = popup
    globalThis.__answer = original
    server.close()
    server.closeAllConnections()
  }
}
