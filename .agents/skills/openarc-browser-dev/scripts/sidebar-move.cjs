// Isolated main-process regression for moving a selection containing tabs and entire folder subtrees.
module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
  const call = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => call(shell, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || Object.keys(initial.folders).length || initial.profiles.length !== 1) throw Error('Start with an empty session')
  const checks = {}
  const samples = {}
  const spaceId = initial.spaces[0].id
  const folder = (name, parentId = null) => act('folder.new', { spaceId, parentId, name })
  const add = () => act('tab.new', { url: 'about:blank' })
  const move = (ids, target = {}) => act('sidebar.move', { ids, spaceId, parentId: null, ...target })
  const matches = (s, parentId, expected) => {
    const folders = Object.values(s.folders).filter(f => f.parentId === parentId && f.spaceId === spaceId)
    const tabs = Object.values(s.tabs).filter(t => t.location === 'pinned' && t.folderId === parentId && t.spaceId === spaceId)
    return [...folders, ...tabs].sort((a, b) => a.order - b.order).map(item => item.id).join() === expected.join()
  }
  const parent = await folder('Parent')
  const nested = await folder('Nested', parent)
  const destination = await folder('Destination')
  const anchor = await folder('Anchor', destination)
  const leaf = await add()
  await act('tab.pin', { tabId: leaf, folderId: nested })
  const first = await add()
  const last = await add()
  const selected = [first, parent, nested, leaf, last, first]
  const target = { parentId: destination, anchorId: anchor }
  checks.rejectCycle = !await move(selected, { parentId: nested })
  checks.rejectSelectedAnchor = !await move(selected, { anchorId: parent })
  checks.rejectForeignAnchor = !await move(selected, { anchorId: anchor })
  checks.rejectStaleRow = !await move([...selected, 'missing'], target)
  const pristine = s => matches(s, null, [parent, destination]) && matches(s, destination, [anchor]) && [first, last].every(id => s.tabs[id].location === 'today')
  checks.intact = pristine(await state())
  checks.accepted = await move(selected, target)
  const moved = await state()
  checks.before = matches(moved, destination, [first, parent, last, anchor])
  checks.nested = matches(moved, parent, [nested]) && matches(moved, nested, [leaf])
  checks.pinned = moved.tabs[first].savedUrl === 'about:blank' && moved.tabs[last].savedUrl === 'about:blank'
  await act('tab.undo')
  checks.atomicUndo = pristine(await state())
  await act('tab.redo')
  checks.atomicRedo = matches(await state(), destination, [first, parent, last, anchor])
  checks.after = await move(selected, { ...target, after: true }) && matches(await state(), destination, [anchor, first, parent, last])
  checks.insertAfterTab = await move([parent, last], { parentId: destination, anchorId: first, after: true }) && matches(await state(), destination, [anchor, first, parent, last])
  await act('tab.undo')
  checks.noSpuriousUndo = matches(await state(), destination, [first, parent, last, anchor])

  const otherSpace = await act('space.new', { name: 'Other Space', icon: '●' })
  const oldPage = webContents.fromId((await state()).tabs[leaf].webContentsId)
  checks.crossSpace = await move(selected, { spaceId: otherSpace })
  const other = await state()
  checks.movedTree = [parent, nested].every(id => other.folders[id].spaceId === otherSpace) && [first, leaf, last].every(id => other.tabs[id].spaceId === otherSpace)
  checks.sameSession = !oldPage.isDestroyed() && other.tabs[leaf].webContentsId === oldPage.id
  await act('tab.undo')
  checks.restoreSpace = matches(await state(), destination, [first, parent, last, anchor])

  const profileId = await act('profile.new', { name: 'Isolated' })
  const cross = await act('space.new', { name: 'Other Profile', icon: '●', profileId })
  checks.rejectParent = !await move(selected, { spaceId: cross, parentId: destination })
  await act('settings.update', { confirmProfileMove: true })
  await overlay.executeJavaScript('window.endMoveWatch = window.openarc.on("overlay", state => { window.moveRequest = state?.moveRequestId }); true')
  // Exit animations may pause when the native view detaches. Only the current panel owns an answer.
  const selector = '[role=alertdialog]:not([inert])'
  const contrast = () => overlay.executeJavaScript(`(() => {
    const card = document.querySelector('${selector}')
    const box = getComputedStyle(card.querySelector('input[type=checkbox] + span'))
    const cancel = card.querySelector('button')
    const canvas = new OffscreenCanvas(1, 1).getContext('2d')
    const paint = layers => {
      for (const color of layers) {
        canvas.fillStyle = color
        canvas.fillRect(0, 0, 1, 1)
      }
      const [r, g, b] = Array.from(canvas.getImageData(0, 0, 1, 1).data, v => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05
    }
    const ratio = (under, over) => {
      const pair = [paint(under), paint([...under, over])]
      return Math.max(...pair) / Math.min(...pair)
    }
    const surface = getComputedStyle(card).backgroundColor
    return {
      ring: ratio([surface, box.backgroundColor], box.boxShadow.slice(0, box.boxShadow.indexOf(')') + 1)) * ratio([surface], box.backgroundColor),
      escape: ratio([surface, getComputedStyle(cancel).backgroundColor], getComputedStyle(cancel.lastElementChild).backgroundColor)
    }
  })()`)
  const prompt = () => overlay.executeJavaScript('document.querySelector("' + selector + '")?.textContent ?? ""')
  let previous
  const answer = async (ok, during, drop) => {
    const pending = drop ? act('tabs.drop', drop) : move(selected, { spaceId: cross })
    const count = drop ? '2 tabs' : '3 tabs'
    let requestId
    for (let i = 0; i < 80; i++) {
      requestId = await overlay.executeJavaScript('window.moveRequest')
      if (requestId && requestId !== previous && (await prompt()).includes(count)) break
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    if (!requestId || requestId === previous) throw Error('Expected a fresh move request')
    if (!(await prompt()).includes(count)) throw Error('Expected confirmation for ' + count)
    const checkbox = 'document.querySelector("' + selector + ' input[type=checkbox]")'
    if (await overlay.executeJavaScript(checkbox + '.checked')) throw Error('Another request inherited a Don’t ask again choice')
    if (!previous) {
      for (const mode of ['light', 'dark']) {
        await act('space.update', { spaceId: cross, theme: { colors: ['#6E6AE8'], mode, intensity: 0.5, grain: 0 } })
        await new Promise(resolve => setTimeout(resolve, 250))
        const { ring, escape } = samples[mode] = await contrast()
        checks[mode + 'Checkbox'] = ring > 1.5
        checks[mode + 'EscapeHint'] = escape > 1.15
      }
      await act('tab.answerMove', { requestId, ok: true, dontAsk: true })
      checks.rejectShell = !!await prompt() && (await state()).settings.confirmProfileMove
      await overlay.executeJavaScript(checkbox + '.click()')
      checks.firstChoice = await overlay.executeJavaScript(checkbox + '.checked')
    } else {
      await call(overlay, 'tab.answerMove', { requestId: previous, ok: true, dontAsk: true })
      checks.rejectReplay = !!await prompt() && (await state()).settings.confirmProfileMove
    }
    previous = requestId
    if (during) {
      await overlay.executeJavaScript(checkbox + '.click()')
      await during()
    }
    await overlay.executeJavaScript('document.querySelectorAll("' + selector + ' button")[' + Number(ok) + '].click()')
    const result = await pending
    for (let i = 0; i < 80 && await prompt(); i++) await new Promise(resolve => setTimeout(resolve, 40))
    if (await prompt()) throw Error('Move request still interactive after reply')
    return result
  }
  checks.cancel = !(await answer(false)) && matches(await state(), destination, [first, parent, last, anchor]) && !oldPage.isDestroyed()
  checks.staleConfirmation = !(await answer(true, () => act('tab.move', { tabId: leaf, location: 'pinned', folderId: destination, spaceId, index: 0 })))
  checks.stalePreference = (await state()).settings.confirmProfileMove
  await act('settings.update', { confirmProfileMove: true })
  await act('tab.undo')
  const drop = { tabIds: [first, last], spaceId: cross, profileId, location: 'today', folderId: null, index: 0 }
  checks.rejectProfileChange = !await act('tabs.drop', { ...drop, profileId: initial.profiles[0].id })
  checks.staleDrop = !await answer(true, () => act('tab.unpin', { tabId: first }), drop)
  const discarded = await state()
  checks.keptDrop = discarded.settings.confirmProfileMove && discarded.tabs[first].location === 'today' &&
    [first, last].every(id => discarded.tabs[id].spaceId === spaceId)
  await act('tab.undo')
  checks.drop = await answer(true, null, drop)
  const dropped = await state()
  checks.dropOrder = [first, last].every(id => dropped.tabs[id].profileId === profileId && dropped.tabs[id].spaceId === cross) &&
    dropped.tabs[first].order < dropped.tabs[last].order
  await act('tab.undo')
  checks.undoDrop = matches(await state(), destination, [first, parent, last, anchor])
  checks.crossProfile = await answer(true)
  checks.cleanupReturnsNothing = await overlay.executeJavaScript('window.endMoveWatch() === undefined')
  const fresh = await state()
  checks.resetSession = oldPage.isDestroyed() && [first, last, leaf].every(id => fresh.tabs[id].profileId === profileId && !fresh.tabs[id].live)
  await act('tab.undo')
  const restored = await state()
  checks.restoreProfile = matches(restored, destination, [first, parent, last, anchor]) && restored.tabs[leaf].profileId === initial.profiles[0].id
  await act('space.activate', { spaceId })
  const splitDrop = { tabIds: [last], spaceId, profileId: initial.profiles[0].id, location: 'pinned', folderId: nested,
    anchorId: leaf, after: true, index: 0, splitWith: leaf }
  checks.wrongSplit = !await act('tabs.drop', { ...splitDrop, splitWith: first })
  checks.splitDrop = await act('tabs.drop', splitDrop)
  const split = await state()
  checks.splitOrder = split.tabs[last].folderId === nested && split.splits[split.tabs[leaf].splitId]?.tabIds.join() === [leaf, last].join()
  await act('tab.undo')
  const undone = await state()
  checks.splitUndo = !undone.tabs[leaf].splitId && !undone.tabs[last].splitId && matches(undone, destination, [first, parent, last, anchor])
  return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
}
