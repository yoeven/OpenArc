// Exercise dynamic Command Bar actions and the real cross-profile confirmation overlay.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Expected isolated browser')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Expected an empty profile')
  const [win] = Object.keys(initial.windows)
  const home = initial.windows[win].activeSpaceId
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 100; i++) {
      if (await test()) return
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const run = async text => {
    await act('command.run', { id: 'tab.new' })
    await until(() => bar.executeJavaScript("document.activeElement?.tagName === 'INPUT' && document.activeElement.value === ''"), 'Command Bar')
    await bar.insertText('/ ' + text)
    await until(() => bar.executeJavaScript(`document.querySelector('[data-cmd-index="0"]')?.textContent.toLowerCase().includes(${JSON.stringify(text.split(' ').at(-1))})`), text)
    await bar.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))")
    await wait(300)
  }
  const prompt = '[role=alertdialog]:not([inert])'
  const answer = async (ok, during, remember = false) => {
    await until(() => bar.executeJavaScript(`!!document.querySelector('${prompt}')`), 'profile confirmation')
    const title = await bar.executeJavaScript(`document.querySelector('${prompt} h2').textContent`)
    if (remember) await bar.executeJavaScript(`document.querySelector('${prompt} input').click()`)
    if (during) await during()
    await bar.executeJavaScript(`document.querySelectorAll('${prompt} button')[${Number(ok)}].click()`)
    await wait(350)
    return title
  }
  await act('settings.update', { searchSuggestions: false, confirmProfileMove: true })
  const profileId = await act('profile.new', { name: 'Team' })
  const work = await act('space.new', { name: 'Workspace', icon: '●', profileId })
  const folderId = await act('folder.new', { spaceId: work, name: 'Projects' })
  await act('space.activate', { spaceId: home })
  const add = tag => act('tab.new', { url: 'about:blank#' + tag })
  const stale = await add('stale')
  await run('move to today in workspace')
  await answer(true, () => act('tab.pin', { tabId: stale }), true)
  const changed = await state()
  checks.staleRow = changed.tabs[stale].spaceId === home && changed.tabs[stale].location === 'pinned' && changed.windows[win].activeSpaceId === home
  checks.stalePreference = changed.settings.confirmProfileMove
  await act('settings.update', { confirmProfileMove: true })
  await act('space.activate', { spaceId: home })
  const other = await add('other')
  await run('pin to projects')
  await answer(true, () => act('space.update', { spaceId: work, profileId: initial.profiles[0].id }))
  const retargeted = await state()
  checks.staleProfile = retargeted.tabs[other].spaceId === home && retargeted.windows[win].activeSpaceId === home
  await act('space.update', { spaceId: work, profileId })
  await act('space.activate', { spaceId: home })
  const left = await add('left')
  const right = await add('right')
  await act('split.add', { tabId: left, withTabId: right, direction: 'column' })
  const before = await state()
  const id = before.tabs[left].splitId
  const intact = s => s.tabs[left].splitId === id && s.tabs[right].splitId === id && JSON.stringify(s.splits[id]) === JSON.stringify(before.splits[id])
  await run('pin to projects')
  if (dir) req('node:fs').writeFileSync(dir + '/move.png', await require('./capture-view.cjs')(bar))
  checks.count = (await answer(false)).includes('2 tabs')
  const cancelled = await state()
  checks.cancel = intact(cancelled) && [left, right].every(key => cancelled.tabs[key].spaceId === home && cancelled.tabs[key].location === 'today')
  await run('pin to projects')
  await answer(true)
  const pinned = await state()
  checks.both = [left, right].every(key => pinned.tabs[key].spaceId === work && pinned.tabs[key].profileId === profileId && pinned.tabs[key].folderId === folderId && pinned.tabs[key].location === 'pinned')
  checks.split = intact(pinned)
  checks.focus = pinned.windows[win].activeSpaceId === work && pinned.windows[win].focusedTabId === right && pinned.folders[folderId].open
  await run('move to today in workspace')
  const today = await state()
  checks.today = intact(today) && [left, right].every(key => today.tabs[key].location === 'today' && today.tabs[key].spaceId === work && !today.tabs[key].folderId)
  checks.order = today.tabs[left].order < today.tabs[right].order
  await act('tab.undo')
  const undo = await state()
  checks.undo = intact(undo) && [left, right].every(key => undo.tabs[key].folderId === folderId)
  const third = await add('third')
  const fourth = await add('fourth')
  for (const withTabId of [third, fourth]) await act('split.add', { tabId: left, withTabId })
  const panes = [left, right, third, fourth]
  await act('split.resize', { splitId: id, sizes: [0.15, 0.25, 0.35, 0.25] })
  await act('split.rename', { splitId: id, title: 'Research' })
  await act('tab.activate', { tabId: right })
  const mixed = await state()
  if (mixed.splits[id]?.tabIds.join() !== panes.join() || mixed.tabs[fourth].location !== 'today' || mixed.tabs[right].folderId !== folderId) throw Error('Expected a mixed four-pane split')
  const together = s => JSON.stringify(s.splits[id]) === JSON.stringify(mixed.splits[id]) && panes.every(key => s.tabs[key].splitId === id)
  await run('pin to projects')
  const grouped = await state()
  checks.mixedFolder = together(grouped) && panes.every(key => grouped.tabs[key].folderId === folderId)
  const homeName = initial.spaces.find(sp => sp.id === home).name.toLowerCase()
  await run('move to today in ' + homeName)
  checks.fourCount = (await answer(true)).includes('4 tabs')
  const returned = await state()
  checks.four = together(returned) && panes.every(key => returned.tabs[key].spaceId === home && returned.tabs[key].location === 'today') &&
    returned.windows[win].focusedTabId === right && returned.windows[win].activeSpaceId === home
  await run('pin to projects')
  await answer(true, () => act('folder.rename', { folderId, name: 'Elsewhere' }))
  const renamed = await state()
  checks.staleFolder = together(renamed) && panes.every(key => renamed.tabs[key].spaceId === home) && renamed.windows[win].activeSpaceId === home
  const nested = await act('folder.new', { spaceId: work, parentId: folderId, name: 'Examples' })
  await run('pin to examples')
  await answer(true, () => act('folder.rename', { folderId, name: 'Reassigned' }), true)
  const changedPath = await state()
  checks.stalePath = together(changedPath) && panes.every(key => changedPath.tabs[key].spaceId === home) && changedPath.settings.confirmProfileMove
  if (checks.stalePath) {
    const similar = await act('folder.new', { spaceId: home, name: 'Old Reassigned' })
    const duplicate = await act('folder.new', { spaceId: home, parentId: similar, name: 'Examples' })
    await run('pin to workspace / reassigned / examples')
    await answer(true, null, true)
    const retry = await state()
    checks.validPreference = together(retry) && panes.every(key => retry.tabs[key].folderId === nested) && !retry.settings.confirmProfileMove
    await act('folder.toggle', { folderId: similar, open: false })
    await act('folder.toggle', { folderId: duplicate, open: false })
    await run('open old reassigned / examples')
    const opened = await state()
    checks.openByPath = opened.windows[win].activeSpaceId === home && opened.folders[similar].open && opened.folders[duplicate].open &&
      together(opened) && panes.every(key => opened.tabs[key].folderId === nested)
  }
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
