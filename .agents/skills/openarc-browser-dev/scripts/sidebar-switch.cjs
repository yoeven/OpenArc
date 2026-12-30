const waitForStartup = require('./wait-for-startup.cjs')

// A Switch to Tab result can refer to a pin below several folded folders.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const ui = name => webContents.getAllWebContents().find(wc => wc.getURL().includes('view=' + name))
  const shell = ui('shell')
  const bar = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (!win || Object.keys(initial.tabs).length || Object.keys(initial.folders).length) throw Error('Start with one empty window')
  const spaceId = initial.windows[win.id].activeSpaceId
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const checks = {}
  const samples = {}
  const shot = async label => {
    if (dir) req('node:fs').writeFileSync(dir + '/' + label + '.png', await require('./capture-view.cjs')(shell))
  }
  const frame = code => shell.executeJavaScript(`(() => {
    const page = document.querySelector('[data-sidebar] [data-space-page="${spaceId}"]')
    const list = page.querySelector('.oa-scroll')
    const live = sel => [...list.querySelectorAll(sel)].filter(el => !el.closest('[inert]'))
    ${code}
  })()`)
  const read = (id, split) => frame(`
    const active = live('[aria-current="page"]')
    const rows = live('${split ? '[data-split="' + split + '"]' : '[data-tab-row="' + id + '"]'}')
    const row = rows[0]
    const r = row?.getBoundingClientRect()
    const lr = list.getBoundingClientRect()
    const hit = r && row.contains(document.elementFromPoint(r.x + 48, r.y + r.height / 2))
    return {
      count: rows.length, active: !!row && active.length === 1 && row.contains(active[0]) && row.dataset.active === 'true',
      visible: !!hit && r.top >= lr.top && r.bottom <= lr.bottom && r.height === 36,
      top: list.scrollTop, left: page.parentElement.parentElement.scrollLeft,
      items: live('[data-folder-row],[data-tab-row],[data-split-row]').slice(0, 7).map(el => el.getAttribute('aria-label')),
      inset: r && r.left - lr.left,
      endInset: r && lr.right - r.right,
      dotted: row?.closest('[data-folder-group]')?.querySelectorAll('[data-folder-row][aria-expanded="false"] svg circle').length
    }
  `)
  const switchTo = async (query, title, tabId, click, label = 'Switch to Tab') => {
    await act('command.run', { id: 'tab.new' })
    await until(() => bar.executeJavaScript('document.activeElement?.getAttribute("role") === "combobox" && !document.activeElement.value'), 'new tab field')
    await bar.insertText(query)
    const row = await until(() => bar.executeJavaScript(`(() => {
      const el = [...document.querySelectorAll('[data-cmd-index]')].find(el => el.innerText.includes(${JSON.stringify(title)}) && el.innerText.includes(${JSON.stringify(label)}))
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { x: r.x + 100, y: r.top + r.height / 2, index: Number(el.dataset.cmdIndex) }
    })()`), 'Switch to Tab under ' + query)
    await wait(180)
    if (click) {
      for (const type of ['mousePressed', 'mouseReleased']) await bar.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: row.x, y: row.y, button: 'left', clickCount: 1 })
    } else {
      for (let i = 0; i <= row.index; i++) {
        const key = i === row.index ? 'Enter' : 'ArrowDown'
        for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 40 })
        await wait(35)
      }
    }
    await until(async () => (await state()).windows[win.id].focusedTabId === tabId, 'activation of existing tab')
    await wait(750)
  }
  win.setSize(1220, 620)
  if (initial.windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
  await act('settings.update', { searchSuggestions: false, sidebarWidth: 240, sidebarPosition: 'left' })
  const empty = await act('tab.new', { url: 'about:blank' })
  const session = webContents.fromId((await state()).tabs[empty].webContentsId).session
  session.protocol.handle('https', () => new Response('<!doctype html><title>Test page</title>', { headers: { 'Content-Type': 'text/html' } }))
  bar.setBackgroundThrottling(false)
  shell.debugger.attach()
  bar.debugger.attach()
  try {
    const names = ['Saved item', 'Project briefs', 'Extra pin']
    const ids = []
    for (const [n, title] of names.entries()) {
      const tabId = await act('tab.new', { url: 'https://' + ['market', 'reports', 'other'][n] + '.example/detail' })
      await waitForStartup(title, async () => (await state()).tabs[tabId]?.title === 'Test page')
      await act('tab.rename', { tabId, title })
      ids.push(tabId)
    }
    const [a, b] = ids
    const outer = await act('folder.new', { name: 'Projects', spaceId })
    const inner = await act('folder.new', { name: 'Reading', parentId: outer, spaceId, tabIds: ids })
    const toggle = (folderId, open) => act('folder.toggle', { folderId, open })
    const activate = tabId => act('tab.activate', { tabId })
    const clickRow = async (id, folder = false, modifiers = 0) => {
      const point = await frame(`
        const el = live('[data-${folder ? 'folder' : 'tab'}-row="${id}"]')[0]
        const r = el?.getBoundingClientRect()
        if (!r || !el.contains(document.elementFromPoint(r.x + 48, r.y + 18))) return null
        return { x: r.x + 48, y: r.y + 18 }
      `)
      if (!point) throw Error('Missing clickable row ' + id)
      for (const type of ['mousePressed', 'mouseReleased']) await shell.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, modifiers, button: 'left', clickCount: 1 })
      await wait(410)
    }
    await activate(empty)
    await toggle(inner, false)
    await toggle(outer, false)
    for (let n = 1; n <= 22; n++) await act('folder.new', { name: 'Shelf ' + n, spaceId })
    await wait(550)
    checks.startFolded = !(await read(a)).count
    checks.scrolledAway = await frame('list.scrollTop = list.scrollHeight; return list.scrollTop > 360')
    const before = (await state()).tabs[a]
    await switchTo('market', names[0], a, true)
    const selected = await state()
    const row = samples.nested = await read(a)
    checks.originalPage = selected.tabs[a].webContentsId === before.webContentsId && Object.keys(selected.tabs).length === 4
    checks.unchangedPin = selected.tabs[a].folderId === inner && selected.tabs[a].customTitle === names[0]
    checks.selection = row.active && row.count === 1
    checks.visible = row.visible && row.left === 0
    checks.nestedStyle = row.inset === 40 && row.endInset === 8 && row.dotted === 3
    checks.path = selected.folders[outer].open && !selected.folders[inner].open && row.items.slice(0, 3).join() === 'Projects,Reading,Saved item'
    checks.noSiblings = !(await read(b)).count && !(await read(ids[2])).count
    await shot('nested')
    await switchTo('Project briefs', names[1], b, false)
    const second = samples.second = await read(b)
    checks.secondPin = second.visible && second.active && second.items.slice(0, 4).join() === 'Projects,Reading,Saved item,Project briefs'
    checks.unselectedHidden = !(await read(ids[2])).count
    await shot('second')
    await clickRow(a, false, 4)
    await act('tab.rename', { tabId: ids[2], title: 'Untouched' })
    await wait(120)
    checks.mixedSelection = await frame("return live('[data-tab-row][aria-pressed=true]').length === 2")
    await clickRow(inner, true)
    checks.tuckInactive = !(await read(a)).count && (await read(b)).active && !(await state()).folders[inner].open
    await clickRow(inner, true)
    checks.openFolder = (await state()).folders[inner].open && (await read(ids[2])).count === 1
    await clickRow(inner, true)
    checks.foldActive = !(await state()).folders[inner].open && (await read(b)).active && !(await read(a)).count
    await frame('list.scrollTop = 0')
    await clickRow(outer, true)
    const compact = samples.compact = await read(b)
    checks.foldAncestor = compact.active && compact.inset === 24 && compact.dotted === 3 && compact.items[1] === names[1]
    const revision = (await state()).windows[win.id].sidebarReveal
    await clickRow(b)
    checks.noSecondReveal = (await state()).windows[win.id].sidebarReveal === revision
    checks.clickCompactPin = !(await state()).folders[outer].open && (await read(b)).top === compact.top
    await act('tab.activate', { tabId: b })
    await wait(300)
    checks.reselectCompactPin = !(await state()).folders[outer].open && (await read(b)).top === compact.top
    await activate(empty)
    await wait(470)
    const lower = samples.today = await read(empty)
    checks.scrolledDown = lower.visible && lower.active && lower.top > 300
    checks.previewStays = (await read(b)).count === 1
    await frame('list.scrollTop = 0')
    await clickRow(outer, true)
    checks.dismiss = !(await read(b)).count && !(await state()).folders[outer].open
    await act('settings.update', { sidebarPosition: 'right' })
    await wait(380)
    await switchTo('market', names[0], a, true)
    checks.right = (await read(a)).visible && (await read(a)).inset === 40
    await frame('list.scrollTop = list.scrollHeight')
    await switchTo('market', names[0], a, false)
    checks.repeat = (await read(a)).visible && (await read(a)).count === 1
    await act('space.togglePinned', { spaceId, open: false })
    await wait(400)
    await activate(b)
    await wait(500)
    const collapsed = await read(b)
    checks.pinnedSection = collapsed.active && collapsed.visible && collapsed.inset === 8 && !(await read(a)).count
    await act('space.togglePinned', { spaceId, open: true })
    await wait(380)
    await act('tab.close', { tabId: b })
    await until(async () => !(await state()).tabs[b].live, 'closed pin')
    await wait(400)
    checks.closeRemovesOnlyPreview = !(await read(b)).count && (await state()).tabs[b].folderId === inner && (await read(a)).active
    const other = await act('space.new', { name: 'Unrelated' })
    await act('tab.new', { url: 'about:blank' })
    await wait(320)
    await switchTo('market', names[0], a, false, initial.spaces[0].name)
    checks.crossSpace = other !== spaceId && (await state()).windows[win.id].activeSpaceId === spaceId && (await read(a)).visible
    await act('split.add', { tabId: a, withTabId: ids[2] })
    await wait(480)
    const split = (await state()).tabs[a].splitId
    const pair = samples.split = await read(a, split)
    checks.foldedSplit = !!split && pair.count === 1 && pair.active && pair.visible && pair.inset === 40
    await act('tab.focusPane', { tabId: a })
    await wait(340)
    const focused = await read(a, split)
    checks.paneChange = focused.active && focused.count === 1 && focused.top === pair.top && focused.visible
    await shot('split')
    const total = Object.keys((await state()).tabs).length
    const staleSpace = await act('tab.new', { spaceId: 'missing', url: 'about:blank' })
    const staleFolder = await act('tab.new', { spaceId, location: 'pinned', folderId: 'missing' })
    const wrongSpace = await act('tab.new', { spaceId: other, location: 'pinned', folderId: inner })
    checks.rejectStaleTarget = !staleSpace && !staleFolder && !wrongSpace && Object.keys((await state()).tabs).length === total

    await act('settings.update', { sidebarWidth: 180 })
    let leaf = null
    for (let n = 1; n <= 12; n++) leaf = await act('folder.new', { spaceId, parentId: leaf, name: 'Level ' + n })
    await toggle(leaf, false)
    const deepPin = () => act('tab.new', { spaceId, location: 'pinned', folderId: leaf, url: 'about:blank', background: true })
    const deep = await deepPin()
    const peer = await deepPin()
    await wait(410)
    checks.deepHidden = !(await read(deep)).count
    await frame('list.scrollTop = 0')
    await activate(deep)
    const fits = row => row.count === 1 && row.active && row.visible && row.left === 0 && row.inset === 64 && row.endInset === 8
    const deepRow = samples.deep = await until(async () => {
      const row = await read(deep)
      return row.visible && row
    }, 'deep projected pin')
    checks.deepPin = fits(deepRow) && deepRow.dotted === 3 && !(await read(peer)).count
    checks.deepFolder = await frame(`
      const folder = live('[data-folder-row="${leaf}"]')[0]
      const r = folder.getBoundingClientRect()
      return list.clientWidth === 180 && list.scrollWidth === list.clientWidth && r.width === 108 &&
        folder.contains(document.elementFromPoint(r.x + 48, r.y + 18))
    `)
    await shot('deep')
    await act('split.add', { tabId: deep, withTabId: peer })
    const deepSplit = (await state()).tabs[deep].splitId
    await wait(410)
    checks.deepSplit = !!deepSplit && fits(await read(deep, deepSplit))
    await act('split.rename', { splitId: deepSplit, title: 'Deep pair' })
    await until(() => frame(`return live('[data-split="${deepSplit}"][aria-label="Deep pair"]').length === 1`), 'named deep split')
    checks.deepNamedSplit = fits(await read(deep, deepSplit))
  } finally {
    shell.debugger.detach()
    bar.debugger.detach()
    session.protocol.unhandle('https')
  }
  return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
}
