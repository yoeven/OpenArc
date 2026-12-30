// Check command availability and dispatch with a disposable local page.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !['user-data-dir', 'use-mock-keychain', 'oa-isolated-test'].every(flag => app.commandLine.hasSwitch(flag)) || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const shell = view('shell')
  const bar = view('overlay')
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  if (Object.keys((await state()).tabs).length) throw Error('Start with no tabs')
  await act('settings.update', { searchSuggestions: false })
  const checks = {}
  const actionPicker = async tabId => {
    const read = code => bar.executeJavaScript(code)
    const key = async key => {
      const windowsVirtualKeyCode = { Tab: 9, Escape: 27, Enter: 13, Backspace: 8, ArrowDown: 40 }[key]
      for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode })
      await wait(70)
    }
    const scoped = () => read(`document.activeElement?.getAttribute('aria-label') === 'Search actions'`)
    await act('command.run', { id: 'tab.new' })
    await wait(320)
    await key('Tab')
    checks.tabActions = await scoped()
    if (!checks.tabActions) {
      await key('Escape')
      await wait(300)
      return
    }
    checks.actionChoices = await read(`!document.activeElement.value && document.querySelectorAll('[role=option]').length > 1 && document.body.innerText.includes('Pin Tab')`)
    await key('Backspace')
    checks.backToTabs = await read(`document.activeElement?.getAttribute('aria-label') === 'Search or Enter URL'`)
    await bar.insertText('/ pin')
    await wait(150)
    await key('ArrowDown')
    await bar.insertText(' unmatched')
    await wait(320)
    checks.editedSlashAction = await read(`document.activeElement?.value.startsWith('/ ') && !document.querySelector('[role=option]')`)
    await read('document.activeElement.select()')
    await key('Backspace')
    await key('Tab')
    const { Worker } = req('node:worker_threads')
    const post = Worker.prototype.postMessage
    const queries = []
    Worker.prototype.postMessage = function (msg, ...args) {
      if (msg?.text && typeof msg.limit === 'number') queries.push(msg.text)
      return post.call(this, msg, ...args)
    }
    try {
      await bar.insertText('github.com')
      await wait(350)
      checks.noSiteHint = await scoped() && await read(`!document.body.innerText.includes('Search GitHub') && !document.querySelector('[role=option]')`)
      await key('Enter')
      checks.noActionSearch = await scoped() && Object.keys((await state()).tabs).length === 1
      await key('Escape')
      checks.escapeActions = await read(`document.activeElement?.getAttribute('aria-label') === 'Search or Enter URL' && !document.activeElement.value`)
      await key('Tab')
      await bar.insertText('pin tab')
      await wait(300)
      checks.actionFilter = await scoped() && await read(`document.querySelector('[role=option]')?.innerText.includes('Pin Tab')`)
      if (dir) req('node:fs').writeFileSync(dir + '/tab-actions.png', await require('./capture-view.cjs')(bar))
      await key('Enter')
      await wait(300)
      checks.actionRan = (await state()).tabs[tabId]?.location === 'pinned'
      checks.noHistoryQuery = !queries.length
      if (checks.actionRan) await act('tab.unpin', { tabId })
    } finally {
      Worker.prototype.postMessage = post
    }
  }
  const query = async (title, run = false, input = title.toLowerCase()) => {
    await act('command.run', { id: 'tab.new' })
    await wait(320)
    const fresh = await bar.executeJavaScript(`document.querySelectorAll('input').length === 1 && document.querySelector('input').value === '' && document.activeElement === document.querySelector('input')`)
    if (!fresh) throw Error('Expected one focused, empty field on opening ' + title)
    await bar.insertText(input)
    await wait(350)
    const selector = run ? '[data-cmd-index="0"]' : '[data-cmd-index]'
    const offered = await bar.executeJavaScript(`[...document.querySelectorAll('${selector} span')].some(el => el.textContent === ${JSON.stringify(title)})`)
    if (input === '/ open air traffic control') checks.onlyActions = offered && await bar.executeJavaScript('document.querySelectorAll("[data-cmd-index]").length === 1')
    if (input === '/ missing action xyz') checks.emptyActions = await bar.executeJavaScript('!document.querySelector("[data-cmd-index]")')
    if (dir && title === 'Restore Data') req('node:fs').writeFileSync(dir + '/restore-action.png', await require('./capture-view.cjs')(bar))
    if (dir && title === 'Open Air Traffic Control') req('node:fs').writeFileSync(dir + '/routing-command.png', await require('./capture-view.cjs')(bar))
    if (dir && input === 'flip to vertical split view') req('node:fs').writeFileSync(dir + '/flip-command.png', await require('./capture-view.cjs')(bar))
    const key = offered && run ? 'Enter' : 'Escape'
    await bar.executeJavaScript(`document.querySelector('input').dispatchEvent(new KeyboardEvent('keydown', { key: '${key}', bubbles: true, cancelable: true }))`)
    await wait(300)
    return offered
  }
  const replace = 'Replace Pin with Current Page'
  checks.empty = !await query(replace)
  checks.emptyZoom = !await query('Zoom to Actual Size')
  checks.emptyCopy = !await query('Duplicate Current Tab', false, 'copy current tab')
  checks.routing = await query('Open Air Traffic Control', false, 'air traffic control')
  await query('Open Air Traffic Control', false, '/ open air traffic control')
  await query('Unknown', false, '/ missing action xyz')
  checks.engine = await query('Open Search Settings')
  bar.send('fullscreen', true)
  try {
    checks.fullScreenOpposite = !await query('Exit Full Screen', false, '/ enter full screen')
    checks.fullScreenExit = await query('Exit Full Screen', false, '/ exit full screen')
  } finally {
    bar.send('fullscreen', false)
  }
  checks.sheet = await query('New Google Sheet')
  checks.calculator = await query('14', false, '2 + 3 * 4')
  checks.closeDecimals = await query('0.01', false, '100 - 99.99') && await query('0.05', false, '14.15 - 14.1')
  checks.spacedMath = await query('-4135', false, '555 - 123 - 4567') && await query('1950', false, '2000-50') && await query('4970', false, '5000-10-20')
  checks.phoneAndDate = !await query('-4135', false, '555-123-4567') && !await query('-2588', false, '1-800-555-1234') &&
    !await query('1985', false, '2026-12-29') && !await query('0.00023692003948667', false, '12/25/2026')
  checks.invalidMath = !await query('Infinity', false, '1 / 0')
  const server = req('node:http').createServer((_request, response) => response.end('<title>Local fixture</title>'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = 'http://127.0.0.1:' + server.address().port
    const tabId = await act('tab.new', { url: base + '/original' })
    await wait(550)
    bar.debugger.attach('1.3')
    try {
      await actionPicker(tabId)
    } finally {
      bar.debugger.detach()
    }
    checks.today = !await query(replace)
    checks.noSplit = !await query('Close Split View')
    checks.noBack = !await query('Go Back in History')
    checks.renameAlias = await query('Rename Current Tab…', false, '/ change current item name')
    checks.copyAlias = await query('Duplicate Current Tab', false, '/ copy current tab')
    checks.addFavorite = await query('Favorite Tab', true, 'move to top apps') && (await state()).tabs[tabId].location === 'favorite'
    checks.removeFavorite = await query('Remove from Favorites', true, 'unpin from top apps') && (await state()).tabs[tabId].location === 'pinned'
    await act('tab.pin', { tabId })
    checks.noDrift = !await query('Reset Tab')
    checks.pinnedClose = await query('Close Tab')
    checks.pinnedNoArchive = !await query('Archive Tab')
    await act('tab.navigate', { tabId, input: base + '/changed' })
    await wait(600)
    checks.back = await query('Go Back in History')
    checks.drift = await query('Reset Tab')
    checks.replaceAlias = await query(replace, false, 'replace pinned tab with the current site')
    checks.replace = await query(replace, true) && (await state()).tabs[tabId].savedUrl === base + '/changed'
    await act('tab.unpin', { tabId })
    checks.archive = await query('Archive Tab', true) && (await state()).archive.some(t => t.url === base + '/changed' && t.reason === 'manual')
    const page = base + '/closed'
    const today = await act('tab.new', { url: page })
    await wait(500)
    checks.todayClose = await query('Close Tab', true) && !(await state()).tabs[today] && (await state()).archive.some(t => t.url === page && t.reason === 'closed')
    if (checks.todayClose) {
      checks.restoreFromMenu = await query('Restore Last Closed Tab', true, 'Reopen Last Closed Tab') &&
        Object.values((await state()).tabs).some(t => t.url === page)
    }
    const left = await act('tab.new', { url: base + '/left' })
    const right = await act('tab.new', { url: base + '/right' })
    await act('split.add', { tabId: left, withTabId: right, direction: 'row' })
    const split = (await state()).tabs[left].splitId
    checks.convert = await query('Convert to Vertical Split View', true) && (await state()).splits[split]?.direction === 'column'
    checks.reverse = await query('Convert to Horizontal Split View', true) && (await state()).splits[split]?.direction === 'row'
    checks.flip = await query('Convert to Vertical Split View', true, 'flip to vertical split view') && (await state()).splits[split]?.direction === 'column'
    checks.alreadyVertical = !await query('Convert to Vertical Split View', false, '/ flip to vertical split view')
    checks.group = await query('Move to New Folder…', true, 'move to new folder')
    const grouped = await state()
    const folder = grouped.tabs[left].folderId
    checks.members = !!folder && grouped.tabs[right].folderId === folder
    checks.fold = await query('Collapse All Folders', true, '/ collapse all folders') && (await state()).folders[folder]?.open === false
    checks.expand = await query('Expand All Folders', true) && (await state()).folders[folder]?.open === true
    checks.tidy = await query('Collapse All Folders', true, 'clean up fol') && (await state()).folders[folder]?.open === false
    checks.reveal = await query('Expand All Folders', true, 'reveal all folders') && (await state()).folders[folder]?.open === true
    const { Menu, dialog } = req('electron')
    const menu = Menu.getApplicationMenu()
    checks.restoreMenu = menu.items.some(item => item.submenu?.items.some(entry => entry.label === 'Restore Data…'))
    const popup = Menu.prototype.popup
    const message = dialog.showMessageBox
    let offered, confirm, response = 1
    try {
      Menu.prototype.popup = function (options) {
        offered = this.items
        options.callback?.()
      }
      dialog.showMessageBox = async (_window, opts) => {
        confirm = opts
        return { response }
      }
      if (Menu.prototype.popup === popup || dialog.showMessageBox === message) throw Error('Could not isolate recovery controls')
      await act('folder.delete', { folderId: folder })
      const before = await state()
      checks.deletedGroup = !before.folders[folder] && !before.tabs[left] && !before.tabs[right]
      checks.restoreAction = await query('Restore Data', true)
      const selection = offered?.find(item => item.enabled && item.label.includes('1 folder, 2 tabs'))
      checks.restoreChoice = !!selection && offered[0]?.label === 'Restore Sidebar Data'
      if (selection) {
        selection.click()
        await wait(100)
        checks.cancelRecovery = confirm?.cancelId === 1 && confirm?.defaultId === 1 && !(await state()).tabs[left]
        response = 0
        await act('command.run', { id: 'app.restoreData' })
        offered[1].click()
        await wait(260)
        const after = await state()
        checks.restoredGroup = after.tabs[left]?.folderId === folder && after.tabs[right]?.folderId === folder && after.splits[split]?.tabIds.length === 2
        checks.restoredCold = after.tabs[left]?.live === false && after.tabs[right]?.live === false
        checks.keepSelection = JSON.stringify(Object.values(before.windows)[0].activeTabBySpace) === JSON.stringify(Object.values(after.windows)[0].activeTabBySpace)
        if (dir) req('node:fs').writeFileSync(dir + '/restored-folder.png', await require('./capture-view.cjs')(shell))
        await act('command.run', { id: 'app.restoreData' })
        checks.once = confirm?.message === 'No sidebar data to restore'
        const spaceId = await act('space.new', { name: 'Recovered Space' })
        const workTab = await act('tab.new', { url: base + '/recovered' })
        await wait(180)
        await act('space.delete', { spaceId })
        await act('command.run', { id: 'app.restoreData' })
        const spaceChoice = offered.find(item => item.label.includes('1 Space, 1 tab'))
        checks.spaceRecovery = !!spaceChoice
        if (spaceChoice) {
          spaceChoice.click()
          await wait(180)
          const restored = await state()
          checks.restoredSpace = restored.spaces.some(sp => sp.id === spaceId && sp.name === 'Recovered Space') && restored.tabs[workTab]?.spaceId === spaceId
          await act('space.delete', { spaceId })
          await act('command.run', { id: 'app.restoreData' })
          const stale = offered[1]
          await act('history.delete', { all: true })
          stale.click()
          await wait(120)
          await act('command.run', { id: 'app.restoreData' })
          checks.cleared = confirm?.message === 'No sidebar data to restore' && !(await state()).tabs[workTab]
        }
      }
    } finally {
      Menu.prototype.popup = popup
      dialog.showMessageBox = message
    }
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
