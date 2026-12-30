// Hold only the picker's state patches. Main and the sidebar see the real selection throughout.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Expected isolated browser')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || Object.keys(initial.windows).length !== 1) throw Error('Expected a blank instance')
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
  const open = async (text, command = 'tab.new') => {
    await act('command.run', { id: command })
    if (!await until(() => bar.executeJavaScript("document.activeElement?.tagName === 'INPUT' && !document.activeElement.closest('[inert]')"))) throw Error('Picker did not open')
    await bar.insertText(text)
    if (!await until(() => bar.executeJavaScript('document.activeElement.value === ' + JSON.stringify(text)))) throw Error('Picker text mismatch')
  }
  const submit = async (modifiers = 8) => {
    bar.debugger.attach('1.3')
    try {
      for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', modifiers, windowsVirtualKeyCode: 13 })
    } finally {
      bar.debugger.detach()
    }
  }
  const hold = async fn => {
    const send = bar.send
    const queue = []
    bar.send = function (event, ...args) {
      if (event === 'statePatch') queue.push(structuredClone(args))
      else send.call(this, event, ...args)
    }
    try {
      await fn()
      if (!queue.some(([patch]) => patch.entries.windows?.[id])) throw Error('Missing held window update')
    } finally {
      bar.send = send
      for (const args of queue) send.call(bar, 'statePatch', ...args)
    }
  }
  const add = name => act('tab.new', { url: 'about:blank#' + name })
  await act('settings.update', { searchSuggestions: false })
  const checkSplit = async name => {
    let base
    const url = 'about:blank#' + name + '-split'
    await hold(async () => {
      base = await add(name)
      await open(url)
      if (dir && name === 'changed') req('node:fs').writeFileSync(dir + '/split.png', await require('./capture-view.cjs')(bar))
      await submit()
      checks[name + 'Detached'] = await until(() => !attached())
    })
    if (attached()) await act('overlay.close')
    const s = await state()
    const added = s.windows[id].focusedTabId
    checks[name + 'Target'] = s.tabs[added]?.url === url && s.splits[s.tabs[base].splitId]?.tabIds.join() === [base, added].join()
    if (s.tabs[base].splitId) await act('split.expand', { tabId: base })
    await wait(180)
    return base
  }
  const first = await checkSplit('blank')
  const second = await checkSplit('changed')
  checks.previousIntact = !(await state()).tabs[first].splitId
  await open('about:blank#current', 'tab.openLocation')
  await submit()
  checks.addressDetached = await until(() => !attached())
  const last = await state()
  const added = last.windows[id].focusedTabId
  checks.addressTarget = last.tabs[added]?.url === 'about:blank#current' && last.splits[last.tabs[second].splitId]?.tabIds.join() === [second, added].join()
  for (const name of ['third', 'fourth']) {
    const withTabId = await add(name)
    await act('split.add', { tabId: second, withTabId })
  }
  const full = await state()
  const group = full.tabs[second].splitId
  if (full.splits[group].tabIds.length !== 4) throw Error('Expected four panes')
  for (const command of ['tab.new', 'tab.openLocation']) {
    const draft = 'about:blank#full-' + command
    await open(draft, command)
    await submit()
    await wait(320)
    const after = await state()
    checks[command + 'FullDraft'] = attached() && await bar.executeJavaScript('document.activeElement?.value === ' + JSON.stringify(draft))
    checks[command + 'NoFifth'] = after.splits[group]?.tabIds.join() === full.splits[group].tabIds.join() && !Object.values(after.tabs).some(t => t.url === draft)
    if (command === 'tab.openLocation' && attached()) {
      await submit(4)
      checks.fullRetry = await until(async () => {
        const s = await state()
        const tab = s.tabs[s.windows[id].focusedTabId]
        return !attached() && tab?.url === draft && !tab.splitId && s.splits[group]?.tabIds.join() === full.splits[group].tabIds.join()
      })
    }
    if (attached()) await act('overlay.close')
    await wait(240)
  }
  await act('split.expand', { tabId: second })
  const home = initial.windows[id].activeSpaceId
  const profileId = await act('profile.new', { name: 'Alternate' })
  const other = await act('space.new', { name: 'Other', icon: '●', profileId })
  await act('space.activate', { spaceId: home })
  await open('about:blank#boundary')
  await hold(async () => {
    await act('space.activate', { spaceId: other })
    await submit()
    await wait(180)
    const s = await state()
    if (dir) req('node:fs').writeFileSync(dir + '/boundary.json', JSON.stringify({ expectedSpace: s.windows[id].activeSpaceId === other, attached: attached(), matching: Object.values(s.tabs).filter(t => t.url === 'about:blank#boundary').length }))
    checks.boundary = s.windows[id].activeSpaceId === other && attached() && !Object.values(s.tabs).some(t => t.url === 'about:blank#boundary')
  })
  if (!await until(() => bar.executeJavaScript("document.activeElement.value === 'about:blank#boundary'"))) throw Error('Expected preserved draft')
  await submit()
  checks.emptyDetached = await until(() => !attached())
  const after = await state()
  const only = after.tabs[after.windows[id].focusedTabId]
  checks.emptyOpensOnce = only?.profileId === profileId && only.spaceId === other && !only.splitId &&
    only.url === 'about:blank#boundary' && Object.values(after.tabs).filter(t => t.profileId === profileId).length === 1
  // A visible Switch to Tab row also belongs to the previous profile until
  // its replacement arrives. An old click must not undo the Space change.
  await act('space.activate', { spaceId: home })
  await act('tab.rename', { tabId: first, title: 'Picker destination' })
  const row = `[...document.querySelectorAll('[data-cmd-index]')].find(el => el.innerText.includes('Picker destination') && el.innerText.includes('Switch to Tab'))`
  await open('Picker dest')
  if (!await until(() => bar.executeJavaScript('!!' + row))) throw Error('Missing named Switch to Tab result')
  await hold(async () => {
    await act('space.activate', { spaceId: other })
    await bar.executeJavaScript(row + '.click()')
    await wait(200)
    checks.switchBoundary = (await state()).windows[id].activeSpaceId === other && attached()
  })
  checks.switchUpdated = await until(() => bar.executeJavaScript("document.activeElement?.value === 'Picker dest' && !" + row))
  await act('overlay.close')
  await wait(250)
  // The user's draft is still in the old profile until the picker receives
  // the new Space. No Return variant may submit it to the other profile.
  for (const [name, modifiers] of [['plain', 0], ['meta', 4], ['peek', 1], ['little', 5]]) {
    await act('space.activate', { spaceId: home })
    const draft = 'about:blank#stale-' + name
    await open(draft)
    const before = await state()
    await hold(async () => {
      await act('space.activate', { spaceId: other })
      await submit(modifiers)
      await wait(240)
      const now = await state()
      checks[name + 'Boundary'] = now.windows[id].activeSpaceId === other && attached() &&
        Object.keys(now.windows).length === Object.keys(before.windows).length && !Object.values(now.tabs).some(t => t.url === draft)
    })
    if (checks[name + 'Boundary']) {
      checks[name + 'Draft'] = await until(() => bar.executeJavaScript('document.activeElement?.value === ' + JSON.stringify(draft)))
      await submit(modifiers)
      checks[name + 'Retry'] = await until(async () => {
        const now = await state()
        const created = Object.values(now.tabs).filter(t => t.url === draft)
        const tab = created[0]
        if (created.length !== 1 || tab.profileId !== profileId) return false
        if (name === 'peek') return now.windows[id].peekTabId === tab.id
        if (name === 'little') return now.windows[tab.windowScope]?.kind === 'little'
        return now.windows[id].focusedTabId === tab.id && tab.spaceId === other
      })
    }
    if (attached()) await act('overlay.close')
    await wait(260)
  }
  // The overlay can still show Alternate when the next picker opens in Home.
  // Hold both patches so the active IDs match again before the first Return.
  await act('space.activate', { spaceId: other })
  await wait(180)
  const back = 'about:blank#return-before-paint'
  const parent = (await state()).windows[id].focusedTabId
  await hold(async () => {
    await act('space.activate', { spaceId: home })
    await open(back)
    await act('space.activate', { spaceId: other })
    await submit()
    await wait(220)
    const s = await state()
    checks.roundTrip = !!parent && s.windows[id].activeSpaceId === other && attached() &&
      s.windows[id].focusedTabId === parent && !Object.values(s.tabs).some(t => t.url === back)
  })
  if (checks.roundTrip) {
    await wait(180)
    checks.roundTripDraft = await bar.executeJavaScript('document.activeElement?.value === ' + JSON.stringify(back))
    await submit()
    checks.roundTripRetry = await until(async () => {
      const s = await state()
      const added = Object.values(s.tabs).filter(t => t.url === back)
      return !attached() && added.length === 1 && added[0].profileId === profileId &&
        s.splits[s.tabs[parent].splitId]?.tabIds.join() === [parent, added[0].id].join()
    })
  }
  const left = await add('left')
  const right = await add('right')
  await act('split.add', { tabId: left, withTabId: right, direction: 'row' })
  const sideGroup = (await state()).tabs[right].splitId
  const picker = async (side, shot) => {
    await open('/ add ' + side + ' split')
    await wait(300)
    const offered = await bar.executeJavaScript(`Array.from(document.querySelectorAll('[role=option]')).some(el => el.innerText.includes('Add ${side} Split'))`)
    if (dir && shot) req('node:fs').writeFileSync(dir + '/' + shot + '.png', await require('./capture-view.cjs')(bar))
    await act('overlay.close')
    await wait(240)
    return offered
  }
  checks.rowSides = await picker('Left', 'row') && !await picker('Top')
  const { Menu } = req('electron')
  const popup = Menu.prototype.popup
  const captureMenu = async (action, args) => {
    let menu
    try {
      Menu.prototype.popup = function (options) { menu = this; options.callback?.() }
      await act(action, args)
      return menu
    } finally {
      Menu.prototype.popup = popup
    }
  }
  const menu = await captureMenu('split.toolbarMenu', { tabId: right })
  const convert = menu?.items.find(item => item.label === 'Convert to Vertical Split View')
  if (!convert) throw Error('Missing toolbar conversion')
  await act('split.setDirection', { splitId: sideGroup, direction: 'column' })
  await convert.click()
  checks.staleConvert = (await state()).splits[sideGroup].direction === 'column'
  if (!checks.staleConvert) await act('split.setDirection', { splitId: sideGroup, direction: 'column' })
  checks.columnSides = await picker('Bottom', 'column') && !await picker('Right')
  await menu.items.find(item => item.label === 'Add Left Split').click()
  await wait(250)
  checks.staleSide = (await state()).splits[sideGroup].tabIds.join() === [left, right].join() && !attached()
  const fresh = await captureMenu('split.toolbarMenu', { tabId: right })
  await fresh.items.find(item => item.label === 'Convert to Horizontal Split View').click()
  checks.freshConvert = (await state()).splits[sideGroup].direction === 'row'
  const sidebarMenu = await captureMenu('split.menu', { splitId: sideGroup })
  const third = await add('three')
  await act('split.add', { tabId: left, withTabId: third })
  const withThree = await state()
  for (const label of ['Duplicate', 'Separate All Tabs', 'Add Tab…']) {
    await sidebarMenu.items.find(item => item.label === label).click()
    const changed = await state()
    checks['stale' + label] = changed.splits[sideGroup]?.tabIds.join() === [left, right, third].join() &&
      Object.keys(changed.tabs).length === Object.keys(withThree.tabs).length && changed.windows[id].focusedTabId === third
    if (!checks['stale' + label]) break
  }
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
