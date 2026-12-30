// Stall only the Command Bar renderer, leaving the selected document and sidebar live.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Requires an isolated development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || Object.keys(initial.windows).length !== 1) throw Error('Start with one blank window')
  const [id] = Object.keys(initial.windows)
  const win = BaseWindow.fromId(Number(id))
  const attached = () => win.contentView.children.some(v => v.webContents === bar && v.getVisible())
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async fn => {
    for (let i = 0; i < 60; i++) {
      if (await fn()) return true
      await wait(40)
    }
    return false
  }
  const read = js => bar.executeJavaScript(js)
  const value = () => read('document.activeElement?.value')
  const rows = () => read(`Array.from(document.querySelectorAll('[data-cmd-index]'), el => el.innerText)`)
  const open = async text => {
    await act('command.run', { id: 'tab.new' })
    if (!await until(async () => await value() === '')) throw Error('Missing picker')
    await bar.insertText(text)
    if (!await until(async () => await value() === text)) throw Error('Missing query')
    await wait(190)
  }
  const click = () => read(`document.querySelector('[data-cmd-index="0"]')?.click()`)
  const submit = async (modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', modifiers, windowsVirtualKeyCode: 13 })
  }
  const arrow = async (key = 'ArrowDown') => {
    for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'ArrowDown' ? 40 : 38 })
  }
  const pickPin = async () => {
    await open('/ pin tab')
    await arrow()
    await arrow('ArrowUp')
    if (!await until(async () => await value() === '/ Pin Tab')) throw Error('Missing explicit Pin Tab selection')
  }
  const cleared = () => read(`!document.querySelector('[role=option][aria-selected=true]') && !document.activeElement.hasAttribute('aria-activedescendant')`)
  const dismiss = async () => {
    if (attached()) await act('overlay.close')
    await wait(260)
  }
  const held = async (fn, holdOverlay = false) => {
    const send = bar.send
    const queue = []
    bar.send = function (event, ...args) {
      if (event === 'statePatch' || holdOverlay && event === 'overlay') queue.push([event, ...structuredClone(args)])
      else send.call(this, event, ...args)
    }
    try {
      await fn()
      if (!queue.length) throw Error('Missing window update')
    } finally {
      bar.send = send
      for (const args of queue) send.call(bar, ...args)
    }
    await wait(170)
  }
  const add = name => act('tab.new', { url: 'about:blank#' + name })
  const noSplit = () => read(`Array.from(document.querySelectorAll('.oa-peek-button'), el => el.title).join() === 'Close (Esc),Open as Tab'`)
  await act('settings.update', { searchSuggestions: false })
  const home = initial.windows[id].activeSpaceId
  await act('peek.open', { url: 'about:blank#no-parent' })
  await wait(420)
  const parentless = (await state()).windows[id].peekTabId
  checks.noParentControls = await noSplit()
  await act('command.run', { id: 'peek.split' })
  checks.noParentSplit = !!parentless && (await state()).windows[id].peekTabId === parentless
  await dismiss()
  const profileId = await act('profile.new', { name: 'Work' })
  const other = await act('space.new', { name: 'Other', icon: '●', profileId })
  await act('space.activate', { spaceId: other })
  const work = await add('work')
  await act('space.activate', { spaceId: home })
  const first = await add('first')
  const second = await add('second')
  bar.debugger.attach('1.3')
  try {
    await pickPin()
    await act('space.activate', { spaceId: other })
    await wait(270)
    checks.profileChoiceCleared = await value() === '/ pin tab' && await cleared()
    await submit()
    await wait(230)
    checks.profileChoiceHeld = attached() && (await state()).tabs[work].location === 'today'
    if (checks.profileChoiceHeld) {
      await arrow()
      await submit()
      checks.profileChoiceRetry = await until(async () => !attached() && (await state()).tabs[work].location === 'pinned')
    }
    await dismiss()
    if ((await state()).tabs[work].location === 'pinned') await act('tab.unpin', { tabId: work })
    await act('space.activate', { spaceId: home })
    await open('/ pin tab')
    checks.offered = (await rows())[0]?.startsWith('Pin Tab')
    await held(async () => {
      await act('space.activate', { spaceId: other })
      await submit()
      await wait(220)
      const s = await state()
      checks.profile = s.windows[id].activeSpaceId === other && s.tabs[work].location === 'today' && s.tabs[second].location === 'today'
    })
    checks.profileDraft = attached() && await value() === '/ pin tab'
    if (checks.profileDraft) {
      await submit()
      checks.retry = await until(async () => !attached() && (await state()).tabs[work].location === 'pinned')
    }
    await dismiss()
    await act('space.activate', { spaceId: home })
    await open('blank#first')
    const tabResult = `Array.from(document.querySelectorAll('[data-cmd-index]')).find(el => el.innerText.includes("Switch to Tab"))`
    if (!await until(() => read('!!' + tabResult))) throw Error('Missing background tab result')
    await held(async () => {
      await act('tab.navigate', { tabId: first, input: 'about:blank#changed' })
      if (!await until(async () => (await state()).tabs[first].url === 'about:blank#changed')) throw Error('Missing background navigation')
      await read(tabResult + '.click()')
      await wait(210)
      checks.staleTabUrl = attached() && (await state()).windows[id].focusedTabId === second
    })
    if (checks.staleTabUrl) checks.staleTabDraft = await value() === 'blank#first' && !await read('!!' + tabResult)
    await dismiss()
    await act('tab.activate', { tabId: second })
    await open('/ archive tab')
    checks.archiveOffered = (await rows())[0]?.startsWith('Archive Tab')
    await held(async () => {
      await act('tab.activate', { tabId: first })
      await click()
      await wait(230)
      const s = await state()
      checks.selection = !!s.tabs[first] && !!s.tabs[second] && s.windows[id].focusedTabId === first && !s.archive.length && attached()
    })
    await dismiss()
    await act('tab.activate', { tabId: second })
    await open('/ pin tab')
    const point = await read(`(() => {
      const rect = document.querySelector('[data-cmd-index="0"]').getBoundingClientRect()
      return { x: rect.x + 40, y: rect.y + rect.height / 2 }
    })()`)
    const mouse = type => bar.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 })
    await mouse('mousePressed')
    await act('tab.activate', { tabId: first })
    await wait(230)
    await mouse('mouseReleased')
    await wait(220)
    const afterRelease = await state()
    checks.pointerTarget = attached() && [first, second].every(t => afterRelease.tabs[t].location === 'today')
    if (checks.pointerTarget) {
      checks.pointerDraft = await value() === '/ pin tab'
      await mouse('mousePressed')
      await mouse('mouseReleased')
      checks.pointerRetry = await until(async () => !attached() && (await state()).tabs[first].location === 'pinned')
    }
    await dismiss()
    if ((await state()).tabs[first].location === 'pinned') await act('tab.unpin', { tabId: first })
    if ((await state()).tabs[second].location === 'pinned') await act('tab.unpin', { tabId: second })
    await act('tab.activate', { tabId: second })
    // Let the renderer catch up. The identical command can now act on a different tab.
    await pickPin()
    await act('tab.activate', { tabId: first })
    await wait(210)
    checks.changedTargetCleared = await cleared()
    await submit()
    await wait(200)
    checks.changedTarget = attached() && (await state()).tabs[first].location === 'today'
    await dismiss()
    if ((await state()).tabs[first].location === 'pinned') await act('tab.unpin', { tabId: first })
    await act('tab.activate', { tabId: second })
    await pickPin()
    await act('tab.pin', { tabId: second })
    if (!await until(async () => (await rows()).some(r => r.startsWith('Unpin Tab')))) throw Error('Missing replacement command')
    checks.replacedCleared = await cleared()
    await submit()
    await wait(200)
    const afterPin = await state()
    checks.replaced = attached() && afterPin.tabs[second].location === 'pinned' && afterPin.spaces.find(sp => sp.id === home).pinnedOpen !== false
    if (checks.replaced) {
      await arrow('ArrowUp')
      await submit()
      checks.reselect = await until(async () => !attached() && (await state()).tabs[second].location === 'today')
    }
    await dismiss()
    if ((await state()).tabs[second].location === 'pinned') await act('tab.unpin', { tabId: second })
    await open('/ pin tab')
    await held(async () => {
      await act('tab.pin', { tabId: second })
      await submit()
      await wait(180)
      checks.noToggle = (await state()).tabs[second].location === 'pinned' && attached()
    })
    await dismiss()
    await act('tab.pin', { tabId: second })
    const folder = await act('folder.new', { spaceId: other, name: 'Projects' })
    await act('space.activate', { spaceId: home })
    await act('tab.activate', { tabId: second })
    await open('/ pin to projects')
    checks.folderOffered = (await rows())[0]?.startsWith('Pin to')
    await held(async () => {
      await act('space.update', { spaceId: other, profileId: initial.windows[id].profileId })
      await submit()
      await wait(220)
      const s = await state()
      checks.folderChanged = s.tabs[second].spaceId === home && s.tabs[second].folderId !== folder && attached()
    })
    await dismiss()
    await act('space.activate', { spaceId: home })
    await act('tab.activate', { tabId: second })
    await act('peek.open', { url: 'about:blank#preview' })
    await wait(450)
    const preview = (await state()).windows[id].peekTabId
    await open('/ ')
    const edit = async text => {
      await read('document.activeElement.select()')
      await bar.insertText(text)
      await wait(180)
      return rows()
    }
    checks.noParent = !(await edit('/ unpin tab')).length && !(await edit('/ move to new folder')).length
    const peekRows = await edit('/ peek')
    checks.peekActions = ['Close Peek', 'Open as Tab', 'Open in Split View'].every(title => peekRows.some(row => row.startsWith(title)))
    if (dir) req('node:fs').writeFileSync(dir + '/peek-actions.png', await require('./capture-view.cjs')(bar))
    const split = await edit('/ open in split view')
    if (split[0]?.startsWith('Open in Split View')) await submit()
    checks.peekSplit = await until(async () => {
      const s = await state()
      return !s.windows[id].peekTabId && s.tabs[second].location === 'pinned' && s.splits[s.tabs[second].splitId]?.tabIds.join() === [second, preview].join()
    })
    for (const expand of [false, true]) {
      await act('peek.open', { url: 'about:blank#' + (expand ? 'expand' : 'close') })
      await wait(400)
      const peek = (await state()).windows[id].peekTabId
      await open(expand ? '/ open as tab' : '/ close peek')
      await click()
      checks[expand ? 'expand' : 'close'] = !!peek && await until(async () => {
        const s = await state()
        return !s.windows[id].peekTabId && !!s.tabs[preview] && (expand
          ? s.windows[id].focusedTabId === peek && s.tabs[peek].location === 'today' && !s.tabs[peek].splitId
          : !s.tabs[peek] && s.windows[id].focusedTabId === preview)
      })
    }
    for (const [name, title] of [['expand', 'Open as Tab'], ['close', 'Close (Esc)'], ['split', 'Open in Split View']]) {
      await act('peek.open', { url: 'about:blank#old-' + name })
      await wait(420)
      const old = (await state()).windows[id].peekTabId
      await held(async () => {
        await act('peek.open', { url: 'about:blank#new-' + name })
        const next = (await state()).windows[id].peekTabId
        await read(`document.querySelector('button[title="${title}"]').click()`)
        await wait(350)
        checks['stale-' + name] = !!old && !!next && next !== old && (await state()).windows[id].peekTabId === next
      }, true)
      await dismiss()
    }
    for (const name of ['third', 'fourth']) {
      const withTabId = await add(name)
      await act('split.add', { tabId: second, withTabId })
    }
    await act('tab.activate', { tabId: second })
    await act('peek.open', { url: 'about:blank#full' })
    await wait(450)
    const full = await state()
    checks.fullSplit = full.splits[full.tabs[second].splitId]?.tabIds.length === 4
    checks.fullControls = await noSplit()
    if (dir) req('node:fs').writeFileSync(dir + '/peek-full.png', await require('./capture-view.cjs')(bar))
    await open('/ peek')
    checks.fullActions = !(await rows()).some(row => row.startsWith('Open in Split View'))
    await dismiss()
    await act('peek.close')
    await wait(320)
    const owner = await act('space.new', { name: 'Pane home', icon: '●' })
    await act('space.activate', { spaceId: owner })
    const favorite = await add('mixedfavorite')
    await act('tab.favorite', { tabId: favorite })
    const partner = await add('partner')
    await act('split.add', { tabId: favorite, withTabId: partner })
    await act('space.activate', { spaceId: home })
    await open('mixedfavorite')
    const result = `Array.from(document.querySelectorAll('[data-cmd-index]')).find(el => /Pane home|Switch to Tab/.test(el.innerText))`
    if (!await until(() => read('!!' + result))) throw Error('Missing Favorite result')
    checks.mixedDestination = await read(result + '.innerText.includes("Pane home")')
    if (dir) req('node:fs').writeFileSync(dir + '/mixed-destination.png', await require('./capture-view.cjs')(bar))
    await held(async () => {
      await act('tab.favorite', { tabId: partner })
      await read(result + '.click()')
      await wait(200)
      checks.staleDestination = attached() && (await state()).windows[id].activeSpaceId === home
    })
    if (checks.staleDestination) {
      await read(tabResult + '.click()')
      checks.destinationRetry = await until(async () => !attached() && (await state()).windows[id].focusedTabId === favorite)
    }
    // A completed hostname can stay identical while the tab changes paths.
    await dismiss()
    const server = req('node:http').createServer((_request, response) => response.end('<title>Local tab</title>'))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const host = 'localhost:' + server.address().port
      const base = 'http://' + host
      const source = await act('tab.new', { url: base + '/one' })
      if (!await until(async () => (await state()).tabs[source]?.title === 'Local tab')) throw Error('Missing local tab')
      const parent = await add('inline-parent')
      const next = base + '/two'
      await act('settings.update', { linkRouting: { routes: [{ conditions: [{ match: 'equals', value: next }], mode: 'all', destination: 'space:' + other }] } })
      await act('command.run', { id: 'tab.new' })
      if (!await until(async () => await value() === '')) throw Error('Missing inline picker')
      await bar.insertText('localh')
      if (!await until(async () => await value() === host && await read(tabResult + '?.getAttribute("aria-selected") === "true"'))) throw Error('Missing inline tab completion')
      const modifiedClick = async () => {
        const point = await read(`(() => {
          const rect = ${tabResult}.getBoundingClientRect()
          return { x: rect.left + 40, y: rect.top + rect.height / 2 }
        })()`)
        for (const type of ['mousePressed', 'mouseReleased']) await bar.debugger.sendCommand('Input.dispatchMouseEvent', {
          type, ...point, modifiers: 4, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0
        })
      }
      const count = Object.keys((await state()).tabs).length
      await held(async () => {
        await act('tab.navigate', { tabId: source, input: next })
        if (!await until(async () => (await state()).tabs[source]?.url === next)) throw Error('Missing local navigation')
        for (const [name, send] of [['inline', () => submit(4)], ['modifiedClick', modifiedClick]]) {
          await send()
          await wait(150)
          const now = await state()
          checks[name + 'Stale'] = attached() && now.windows[id].focusedTabId === parent && Object.keys(now.tabs).length === count
          if (!checks[name + 'Stale']) break
        }
      })
      if (checks.modifiedClickStale) {
        await modifiedClick()
        checks.copyWithoutRouting = await until(async () => {
          const s = await state()
          const copy = s.tabs[s.windows[id].focusedTabId]
          return !attached() && copy?.id !== source && copy?.url === next && copy.spaceId === home && Object.keys(s.tabs).length === count + 1
        })
      }
    } finally {
      server.close()
      await act('settings.update', { linkRouting: { routes: [] } })
    }
    // Modified Return opens a copy. Its source row can change before the picker repaints.
    const chooseTab = async query => {
      await open(query)
      if (!await until(() => read('!!' + tabResult))) throw Error('Missing Switch to Tab for ' + query)
      await arrow()
      if (!await until(() => read(tabResult + '.getAttribute("aria-selected") === "true"'))) throw Error('Missing tab selection for ' + query)
    }
    for (const [name, modifiers] of [['new', 4], ['split', 8], ['peek', 1], ['little', 5]]) {
      await dismiss()
      const source = await add('stale-' + name)
      const parent = await add('parent-' + name)
      const query = 'blank#stale-' + name
      const next = 'blank#fresh-' + name
      await chooseTab(query)
      if (dir && name === 'new') req('node:fs').writeFileSync(dir + '/tab-choice.png', await require('./capture-view.cjs')(bar))
      const before = await state()
      await held(async () => {
        await act('tab.navigate', { tabId: source, input: 'about:' + next })
        if (!await until(async () => (await state()).tabs[source]?.url === 'about:' + next)) throw Error('Missing background navigation for ' + name)
        await submit(modifiers)
        await wait(180)
        const now = await state()
        checks[name + 'StaleTab'] = attached() && now.windows[id].focusedTabId === parent && !now.windows[id].peekTabId &&
          Object.keys(now.windows).length === Object.keys(before.windows).length && Object.keys(now.tabs).length === Object.keys(before.tabs).length &&
          !Object.values(now.tabs).some(t => t.url === 'about:' + query)
      })
      if (!checks[name + 'StaleTab']) continue
      checks[name + 'PreserveQuery'] = await value() === query && await cleared()
      await dismiss()
      await chooseTab(next)
      await submit(modifiers)
      checks[name + 'FreshCopy'] = await until(async () => {
        const s = await state()
        const copies = Object.values(s.tabs).filter(t => t.id !== source && t.url === 'about:' + next)
        if (copies.length !== 1 || s.tabs[source]?.url !== 'about:' + next) return false
        const copy = copies[0]
        if (name === 'little') return s.windows[copy.windowScope]?.kind === 'little'
        if (name === 'peek') return s.windows[id].peekTabId === copy.id
        if (name === 'split') return s.splits[copy.splitId]?.tabIds.join() === [parent, copy.id].join()
        return s.windows[id].focusedTabId === copy.id && !copy.splitId
      })
    }
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    bar.debugger.detach()
  }
}
