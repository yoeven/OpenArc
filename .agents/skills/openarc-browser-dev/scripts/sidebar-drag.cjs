// Trusted drag input plus same-turn pointer races in an isolated, empty OpenArc profile.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const read = code => shell.executeJavaScript(code)
  const act = (...args) => read('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length || initial.spaces.length !== 1 || Object.keys(initial.folders).length) throw Error('Start with one blank window')
  const checks = {}
  const samples = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const tab = async title => {
    const tabId = await act('tab.new', { url: 'about:blank' })
    await act('tab.rename', { tabId, title })
    return tabId
  }
  const point = (sel, x, y) => read(`(() => {
    const r = document.querySelector('${sel}').getBoundingClientRect()
    return { x: Math.round(r.left + r.width * ${x}), y: Math.round(r.top + r.height * ${y}) }
  })()`)
  const mouse = (type, point, buttons) => shell.debugger.sendCommand('Input.dispatchMouseEvent', {
    type, ...point, buttons, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1
  })
  const drag = async (from, to, { cancel = false, quick = false, interrupt } = {}) => {
    const start = await point(from, 0.5, 0.5)
    let end = start
    await mouse('mouseMoved', start, 0)
    await mouse('mousePressed', start, 1)
    try {
      await mouse('mouseMoved', { ...start, x: start.x + 10 }, 1)
      await wait(quick ? 40 : 150)
      // The empty Favorites target only appears once the drag starts.
      end = typeof to === 'function' ? await to() : to
      for (let i = 1; i <= 8; i++) {
        await mouse('mouseMoved', { x: Math.round(start.x + (end.x - start.x) * i / 8), y: Math.round(start.y + (end.y - start.y) * i / 8) }, 1)
        await wait(quick ? 3 : 24)
      }
      await wait(quick ? 8 : 110)
      if (cancel) {
        for (const type of ['rawKeyDown', 'keyUp']) await shell.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      }
      const over = await read(`[...document.querySelectorAll('div')].find(el => /^Split (Left|Right|Top|Bottom)$/.test(el.textContent) && el.style.opacity === '1')?.textContent`)
      if (interrupt) await interrupt()
      return over
    } finally {
      await mouse('mouseReleased', end, 0)
      await wait(450)
    }
  }
  const spaceId = initial.spaces[0].id
  const row = id => '[data-tab-row="' + id + '"]'
  const pane = (id, x, y) => point('[data-slot="' + id + '"]', x, y)
  win.setSize(1160, 780)
  await act('settings.update', { sidebarWidth: 246, sidebarPosition: 'left', searchSuggestions: false })
  if (initial.windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
  await act('tab.favorite', { tabId: await tab('Favorite') })
  const folderId = await act('folder.new', { spaceId, name: 'Pinned' })
  const base = await tab('Inside folder')
  await act('tab.pin', { tabId: base, folderId })
  const a = await tab('First')
  const b = await tab('Second')
  const target = await tab('Destination')
  const activate = async tabId => {
    await act('tab.activate', { tabId })
    await wait(450)
  }
  const showing = async tabId => {
    const s = await state()
    return s.windows[win.id].focusedTabId === tabId && win.contentView.children.some(v => v.webContents?.id === s.tabs[tabId]?.webContentsId && v.getVisible())
  }
  const click = async tabId => {
    const at = await point(row(tabId), 0.5, 0.5)
    await mouse('mouseMoved', at, 0)
    await mouse('mousePressed', at, 1)
    await mouse('mouseReleased', at, 0)
    await wait(300)
  }
  const same = (actual, expected) => actual?.join() === expected.join()
  shell.debugger.attach('1.3')
  try {
    await shell.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    await activate(base)
    // One renderer task forces release before dnd-kit can commit its active row.
    for (const end of ['pointerup', 'pointercancel']) {
      await read(`(() => {
        const el = document.querySelector('${row(a)}')
        const r = el.getBoundingClientRect()
        const send = (type, dx, buttons) => el.dispatchEvent(new PointerEvent(type, {
          pointerType: 'mouse', pointerId: 1, isPrimary: true, button: 0, buttons, bubbles: true, cancelable: true,
          clientX: r.left + r.width / 2 + dx, clientY: r.top + r.height / 2
        }))
        send('pointerdown', 0, 1)
        send('pointermove', 12, 1)
        send('${end}', 12, 0)
        el.click()
      })()`)
      await wait(600)
      checks[end + 'RestoresView'] = await showing(base)
      await click(b)
      checks[end + 'NextClick'] = await showing(b)
      await activate(base)
    }
    const otherSpace = await act('space.new', { name: 'Drag interruption' })
    const otherTab = await tab('Different Space')
    await act('space.activate', { spaceId })
    await activate(base)
    for (const cause of ['blur', 'space']) {
      const over = await drag(row(a), await pane(base, 0.2, 0.5), { interrupt: async () => {
        if (cause === 'blur') await read('window.dispatchEvent(new Event("blur"))')
        else await act('space.activate', { spaceId: otherSpace })
        await wait(550)
        checks[cause + 'ReleasesBeforeMouseup'] = await showing(cause === 'blur' ? base : otherTab)
      } })
      const s = await state()
      checks[cause + 'NoStaleDrop'] = over === 'Split Left' && !Object.keys(s.splits).length && s.tabs[a].spaceId === spaceId && s.tabs[a].location === 'today'
      if (Object.keys(s.splits).length) await act('tab.undo')
      if (cause === 'space') await act('space.activate', { spaceId })
      await activate(base)
    }
    await drag(row(a), await pane(base, 0.2, 0.5), { cancel: true })
    checks.escapeCancels = !Object.keys((await state()).splits).length && (await state()).tabs[a].location === 'today'
    for (const [side, x, y, first, direction] of [['Left', 0.2, 0.5, true, 'row'], ['Right', 0.8, 0.5, false, 'row'], ['Top', 0.5, 0.2, true, 'column'], ['Bottom', 0.5, 0.8, false, 'column']]) {
      const over = await drag(row(a), await pane(base, x, y))
      const s = await state()
      const split = s.splits[s.tabs[base].splitId]
      samples[side] = { over, direction: split?.direction, first: split?.tabIds[0] === a, location: s.tabs[a].location }
      checks[side + 'Intent'] = over === 'Split ' + side
      checks[side + 'Position'] = split?.direction === direction && same(split.tabIds, first ? [a, base] : [base, a])
      checks[side + 'Folder'] = s.tabs[a].location === 'pinned' && s.tabs[a].folderId === folderId
      checks[side + 'SingleRow'] = !!split && await read('document.querySelectorAll(\'[data-split="' + split.id + '"]\').length === 1')
      if (dir && side === 'Left') req('node:fs').writeFileSync(dir + '/left-split.png', await require('./capture-view.cjs')(shell))
      if (split) await act('tab.undo')
      await activate(base)
      const restored = await state()
      checks[side + 'Undo'] = !restored.tabs[a].splitId && restored.tabs[a].location === 'today' && restored.tabs[base].folderId === folderId
    }
    await act('split.add', { tabId: a, withTabId: b })
    await activate(target)
    const pair = '[data-split="' + (await state()).tabs[a].splitId + '"]'
    await drag(pair, await pane(target, 0.8, 0.5))
    const grouped = await state()
    const group = grouped.splits[grouped.tabs[target].splitId]
    checks.pairIntact = same(group?.tabIds, [target, a, b])
    if (group) {
      const highlight = await drag('[data-split="' + group.id + '"]', await pane(target, 0.1, 0.5))
      checks.noSelfTarget = !highlight && same((await state()).splits[group.id]?.tabIds, group.tabIds)
    }
    for (let i = 0; i < 23; i++) await tab('Scroll ' + i)
    await wait(460)
    const hidden = await read(`(() => {
      const scroller = document.querySelector('[data-space-page] .oa-scroll')
      const target = [...scroller.querySelectorAll('[data-tab-row]')][8]
      const top = scroller.getBoundingClientRect().top
      scroller.scrollTop += target.getBoundingClientRect().top + 18 - (top - 15)
      return { x: 104, y: Math.round(top - 15) }
    })()`)
    await wait(200)
    const visibleId = await read(`document.elementFromPoint(104, ${hidden.y + 178}).closest('[data-tab-row]')?.dataset.tabRow`)
    checks.overFixedHeader = !await read(`document.elementFromPoint(104, ${hidden.y}).closest('.oa-scroll')`)
    const snapshot = async () => Object.values((await state()).tabs).map(t => [t.id, t.order, t.folderId, t.splitId].join(':')).join()
    const before = await snapshot()
    if (visibleId) await drag(row(visibleId), hidden, { quick: true })
    checks.noHiddenDrop = !!visibleId && before === await snapshot()

    // The active pin is drawn under Outer, but insertions beside it still belong in Inner.
    const foldedSpace = await act('space.new', { name: 'Folded drag' })
    const outer = await act('folder.new', { spaceId: foldedSpace, name: 'Outer' })
    const left = await tab('Before')
    const pin = await tab('Active pin')
    const right = await tab('After')
    const inner = await act('folder.new', { spaceId: foldedSpace, parentId: outer, name: 'Inner', tabIds: [left, pin, right] })
    const moving = await tab('From Today')
    await act('folder.toggle', { folderId: inner, open: false })
    await activate(pin)
    // Fold an already selected descendant. A first-time search into a hidden path intentionally opens Outer.
    await act('folder.toggle', { folderId: outer, open: false })
    await activate(pin)
    const folder = id => '[data-folder-row="' + id + '"]'
    const folded = s => s.folders[outer]?.parentId === null && !s.folders[outer].open &&
      s.folders[inner]?.parentId === outer && !s.folders[inner].open && s.tabs[pin]?.folderId === inner
    const children = s => Object.values(s.tabs).filter(t => t.folderId === inner).sort((a, b) => a.order - b.order).map(t => t.id)
    checks.foldedProjection = folded(await state()) && await read(`(() => {
      const visible = selector => [...document.querySelectorAll(selector)].filter(el => !el.closest('[inert]'))
      return visible('${folder(outer)}').length === 1 && visible('${row(pin)}[aria-current="page"]').length === 1 &&
        !visible('${folder(inner)},${row(left)},${row(right)}').length
    })()`)
    // A 36 pt hit region is centered in a 41 pt row. Sample both halves of the gap separately.
    const edge = (after, gap) => read(`(() => {
      const el = document.querySelector('${row(pin)}')
      const r = el.getBoundingClientRect()
      const x = Math.round(r.left + r.width / 2)
      const y = Math.round(${after ? 'r.bottom' : 'r.top'}) + ${(after ? 1 : -1) * (gap ? 1 : -4)}
      const hit = document.elementFromPoint(x, y)
      if (!hit || !el.parentElement.contains(hit) || el.contains(hit) === ${gap}) throw Error('Expected a visible projected pin ${gap ? 'gap' : 'edge'}')
      return { x, y }
    })()`)
    const original = await snapshot()
    for (const gap of [false, true]) for (const after of [false, true]) {
      const name = 'folded' + (gap ? 'Gap' : 'Edge') + (after ? 'After' : 'Before')
      await drag(row(moving), await edge(after, gap))
      const moved = await state()
      checks[name] = folded(moved) && moved.tabs[moving]?.location === 'pinned' && moved.tabs[moving].folderId === inner &&
        same(children(moved), after ? [left, pin, moving, right] : [left, moving, pin, right])
      if (await snapshot() !== original) await act('tab.undo')
      await activate(pin)
      const restored = await state()
      checks[name + 'Undo'] = checks[name] && folded(restored) && restored.tabs[moving]?.location === 'today' && await snapshot() === original
    }
    let draggingOuter = false
    await drag(folder(outer), await edge(false, false), { interrupt: async () => {
      draggingOuter = await read(`document.querySelector('.oa-sidebar-tile[style*="grabbing"]')?.textContent.trim() === 'Outer'`)
    } })
    checks.foldedAncestorCycle = draggingOuter && folded(await state()) && await snapshot() === original

    // A new profile has no Favorites or pins. Each target must take its first tab, even when the pointer hurries.
    const emptySpace = await act('space.new', { name: 'Empty targets', profileId: await act('profile.new', { name: 'Empty' }) })
    const emptyFolder = await act('folder.new', { spaceId: emptySpace, name: 'Empty folder' })
    const only = await tab('First of its kind')
    await tab('Stays in Today')
    await activate(only)
    const favorites = '[data-sidebar] .col-span-full'
    const pinned = `[data-space-page="${emptySpace}"] .oa-scroll > div`
    for (const quick of [false, true]) {
      const pace = quick ? 'Quick' : ''
      for (const [name, target, expected] of [
        ['emptyFolder', () => point(folder(emptyFolder), 0.5, 0.5), t => t.location === 'pinned' && t.folderId === emptyFolder],
        ['emptyFavorites', () => point(favorites, 0.5, 0.5), t => t.location === 'favorite']
      ]) {
        await drag(row(only), target, { quick })
        checks[name + pace] = expected((await state()).tabs[only])
        await act('tab.undo')
        await wait(450)
        checks[name + pace + 'Undo'] = (await state()).tabs[only].location === 'today'
      }
    }
    await act('folder.delete', { folderId: emptyFolder })
    await wait(450)
    for (const quick of [false, true]) {
      const pace = quick ? 'Quick' : ''
      await drag(row(only), () => point(pinned, 0.5, 0.5), { quick })
      const pin = (await state()).tabs[only]
      checks['emptyPinned' + pace] = pin.location === 'pinned' && pin.spaceId === emptySpace && pin.folderId === null
      await act('tab.undo')
      await wait(450)
    }
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (!shell.isDestroyed() && shell.debugger.isAttached()) shell.debugger.detach()
  }
}
