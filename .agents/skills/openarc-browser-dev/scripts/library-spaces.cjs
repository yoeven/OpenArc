// Drop onto a different Library column without visiting that Space first.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Expected isolated browser')
  const view = kind => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + kind))
  const shell = view('shell')
  const bar = view('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const read = js => shell.executeJavaScript(js)
  const act = (...args) => read('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.spaces.length !== 1) throw Error('Expected blank sidebar')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const shot = async (name, wc = shell) => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(wc))
  }
  const add = async title => {
    const tabId = await act('tab.new', { url: 'about:blank#' + title })
    await act('tab.rename', { tabId, title })
    return tabId
  }
  win.setSize(1160, 780)
  if (initial.windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
  await act('settings.update', { confirmProfileMove: true, sidebarPosition: 'left' })
  const home = initial.spaces[0].id
  const moving = await add('Research')
  const extra = await add('Notes')
  const keep = await add('Selected')
  const profileId = await act('profile.new', { name: 'Team' })
  const work = await act('space.new', { name: 'Studio', profileId, icon: '●' })
  const target = await add('Reference')
  const spare = await add('Appendix')
  await act('tab.activate', { tabId: keep })
  await act('command.run', { id: 'library.spaces' })
  await wait(750)
  const point = (space, id, ratio) => read(`(() => {
    const r = document.querySelector('[data-library-space="${space}"] [data-tab-row="${id}"]').getBoundingClientRect()
    const x = Math.round(r.left + r.width * ${ratio})
    const y = Math.round(r.top + r.height * 0.5)
    if (document.elementFromPoint(x, y)?.closest('[data-tab-row]')?.dataset.tabRow !== '${id}') throw Error('Unreachable row')
    return { x, y }
  })()`)
  const mouse = (type, point, buttons, modifiers = 0) => shell.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, ...point, buttons, modifiers, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: 1
  })
  const checks = {}
  const prompt = '[role=alertdialog]:not([inert])'
  const preserved = s => s.windows[win.id].activeSpaceId === home && s.windows[win.id].focusedTabId === keep
  shell.debugger.attach('1.3')
  try {
    await shell.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    const drop = async (ok, multiple = false) => {
      const from = await point(home, moving, 0.4)
      const to = await point(work, target, multiple ? 0.3 : 0.7)
      await mouse('mouseMoved', from, 0)
      await mouse('mousePressed', from, 1)
      try {
        for (let i = 1; i <= 10; i++) {
          await mouse('mouseMoved', { x: Math.round(from.x + (to.x - from.x) * i / 10), y: Math.round(from.y + (to.y - from.y) * i / 10) }, 1)
          await wait(i === 1 ? 160 : 28)
        }
        await wait(160)
        await shot('over')
      } finally {
        await mouse('mouseReleased', to, 0)
      }
      for (let i = 0; i < 40; i++) {
        if (await bar.executeJavaScript(`document.querySelector('${prompt} h2')?.textContent.includes('Studio')`)) {
          await wait(250)
          checks.warning = await bar.executeJavaScript(`document.querySelector('${prompt} #move-undo')?.textContent.includes('unsaved changes')`)
          if (multiple) checks.count = await bar.executeJavaScript(`document.querySelector('${prompt} h2').textContent.includes('2 tabs')`)
          await shot('question', bar)
          await bar.executeJavaScript(`document.querySelectorAll('${prompt} button')[${Number(ok)}].click()`)
          await wait(600)
          return true
        }
        await wait(50)
      }
      return false
    }
    checks.asked = await drop(false)
    const before = await state()
    checks.cancel = preserved(before) && before.tabs[moving].spaceId === home && !before.tabs[target].splitId
    if (checks.asked && checks.cancel) {
      checks.again = await drop(true)
      const after = await state()
      const group = after.splits[after.tabs[target].splitId]
      checks.split = group?.tabIds.join() === [target, moving].join() && after.tabs[moving].splitId === group.id
      checks.profile = after.tabs[moving].spaceId === work && after.tabs[moving].profileId === profileId
      checks.selection = preserved(after)
      await shot('grouped')
      await act('tab.undo')
      const undone = await state()
      checks.undo = preserved(undone) && undone.tabs[moving].spaceId === home && !undone.tabs[target].splitId && !undone.tabs[moving].splitId
      await wait(450)
      for (const id of [extra, keep, moving]) {
        const p = await point(home, id, 0.4)
        await mouse('mouseMoved', p, 0, 4)
        await mouse('mousePressed', p, 1, 4)
        await mouse('mouseReleased', p, 0, 4)
        await wait(100)
      }
      await shot('selected')
      checks.multi = await drop(true, true)
      const joined = await state()
      checks.multiOrder = preserved(joined) && joined.splits[joined.tabs[target].splitId]?.tabIds.join() === [extra, moving, target].join()
      if (checks.multiOrder) {
        await shot('three')
        await act('tab.undo')
        const retry = await state()
        checks.multiUndo = preserved(retry) && [extra, moving].every(id => retry.tabs[id].spaceId === home && !retry.tabs[id].splitId) && !retry.tabs[target].splitId
      }
    }
    // Rows picked in another Space's column survive unrelated updates and leave with their row or the Library.
    const picked = () => read(`[...document.querySelectorAll('[data-library-space="${work}"] [data-tab-row][aria-pressed=true]')].map(el => el.dataset.tabRow).toSorted().join()`)
    const both = [target, spare].toSorted().join()
    const pick = async () => {
      for (const id of [target, spare]) {
        const p = await point(work, id, 0.4)
        await mouse('mouseMoved', p, 0, 4)
        await mouse('mousePressed', p, 1, 4)
        await mouse('mouseReleased', p, 0, 4)
        await wait(100)
      }
      return await picked() === both
    }
    await wait(450)
    checks.otherColumn = await pick()
    await act('tab.rename', { tabId: keep, title: 'Selected again' })
    await wait(200)
    checks.otherColumnKept = await picked() === both
    await act('tabs.move', { tabIds: [spare], location: 'today', spaceId: home, folderId: null, index: 0 })
    await wait(200)
    checks.movedRowClears = await picked() === ''
    await act('tab.undo')
    await wait(450)
    checks.pickedAgain = await pick()
    for (const id of ['library.downloads', 'library.spaces']) {
      await act('command.run', { id })
      await wait(750)
    }
    checks.leavingClears = await picked() === ''

    // Escape belongs to the drag first, then to the Library.
    const library = () => read('!!document.querySelector("[data-library-space]")')
    const escape = async () => {
      for (const type of ['rawKeyDown', 'keyUp']) await shell.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await wait(750)
    }
    const held = await point(home, moving, 0.4)
    await mouse('mouseMoved', held, 0)
    await mouse('mousePressed', held, 1)
    try {
      for (const dx of [12, 40]) {
        await mouse('mouseMoved', { x: held.x + dx, y: held.y }, 1)
        await wait(160)
      }
      const ghost = () => read(`!!document.querySelector('.oa-sidebar-tile[style*="grabbing"]')`)
      const dragging = await ghost()
      await escape()
      checks.escapeCancelsDrag = dragging && !await ghost() && await library()
    } finally {
      await mouse('mouseReleased', held, 0)
    }
    await escape()
    checks.escapeClosesLibrary = !await library()
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
  }
}
