// Exercise URL routing across native windows without sending a real Apple event.
module.exports = async (req, dir) => {
  const { app, webContents, BaseWindow, Menu } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Expected isolated browser')
  const open = require('./open-test-window.cjs')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const value = await fn()
      if (value) return value
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const call = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => call(shell, ...args)
  const first = await invoke('state.get')
  const regular = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  if (Object.keys(first.windows).length !== 1 || Object.keys(first.tabs).length) throw Error('Start with one blank window')
  const checks = {}
  let pending
  const server = req('node:http').createServer((q, r) => {
    r.setHeader('Content-Type', 'text/html')
    if (q.url === '/work/redirect') return r.writeHead(302, { Location: '/mini/redirected' }).end()
    if (q.url === '/work/slow' || q.url === '/work/pending') {
      pending = r
      return
    }
    r.end('<title>Window fixture</title><a target="_blank" href="/work/from-preview">Visit</a>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  const deliver = path => app.emit('open-url', { preventDefault() {} }, base + path)
  const loaded = (sender, path) => until(async () => {
    const s = await call(sender, 'state.get')
    const rows = Object.values(s.tabs).filter(t => t.url === base + path)
    const tab = rows[0]
    const wc = tab && webContents.fromId(tab.webContentsId ?? -1)
    if (!wc || wc.getTitle() !== 'Window fixture' || wc.isLoading()) return
    const owner = Object.values(s.windows).find(w => w.activeTabBySpace[w.activeSpaceId] === tab.id)
    return { owner, tab, wc, s, count: rows.length }
  }, path)
  const visible = async (wc, owner) => {
    const win = BaseWindow.fromId(owner.id)
    return until(() => {
      const view = win.contentView.children.find(v => v.webContents === wc && v.getVisible())
      // Peek parks its visible native view outside the window during entry.
      return !!view && view.getBounds().x >= 0 && view.getBounds().width > 100 && view.getBounds().height > 100
    }, 'visible destination view')
  }
  const click = async (page, path) => {
    await page.executeJavaScript('document.querySelector("a").href = ' + JSON.stringify(base + path))
    for (const type of ['mouseDown', 'mouseUp']) page.sendInputEvent({ type, x: 18, y: 15, button: 'left', clickCount: 1 })
  }
  const close = async w => {
    w.close()
    await until(() => w.isDestroyed(), 'window close')
  }
  const linkAction = (page, path, kind = 'link') => {
    const popup = Menu.prototype.popup
    const media = ['image', 'video', 'audio'].includes(kind)
    const label = 'Open ' + kind[0].toUpperCase() + kind.slice(1) + ' in New Tab'
    let item
    const capture = function () { item = this.items.find(i => kind === 'address' ? i.label.startsWith('Go to ') : i.label === label) }
    try {
      Menu.prototype.popup = capture
      if (Menu.prototype.popup !== capture) throw Error('Menu interception failed')
      page.emit('context-menu', {}, {
        frame: page.mainFrame, x: 1, y: 1, pageURL: page.getURL(), linkURL: kind === 'link' ? base + path : '', linkText: 'Link',
        srcURL: media ? base + path : '', mediaType: media ? kind : 'none', mediaFlags: {}, editFlags: {}, selectionText: kind === 'address' ? base + path : ''
      })
    } finally {
      Menu.prototype.popup = popup
    }
    if (!item?.enabled) throw Error('Missing context command for ' + kind)
    return () => item.click()
  }
  try {
    const home = first.spaces[0].id
    const profileId = await invoke('profile.new', { name: 'Team' })
    const work = await invoke('space.new', { name: 'Work', icon: '★', profileId })
    const peer = await invoke('space.new', { name: 'Other', icon: '●', profileId })
    const rule = (value, destination) => ({ mode: 'all', conditions: [{ match: 'contains', value }], destination })
    await invoke('settings.update', { openExternalLinksInLittleArc: false, linkRouting: { routes: [
      rule('/work/', 'space:' + work), rule('/mini/', 'little')
    ] } })
    await invoke('space.activate', { spaceId: work })
    const workTab = await invoke('tab.new', { url: base + '/one' })
    const workSession = (await loaded(shell, '/one')).wc.session
    const extra = async (spaceId, path) => {
      const child = await open(req, 'main', () => invoke('app.newWindow', {}))
      await call(child.shell, 'overlay.close')
      await call(child.shell, 'space.activate', { spaceId })
      await call(child.shell, 'tab.new', { url: base + path })
      return child.win
    }
    const second = await extra(work, '/two')
    const third = await extra(home, '/three')
    const source = await loaded(shell, '/three')
    const homeSession = source.wc.session
    second.emit('focus')
    third.emit('focus')
    deliver('/work/delivery')
    const chosen = await loaded(shell, '/work/delivery')
    checks.recentMatch = chosen.owner?.id === second.id && chosen.s.windows[regular.id].focusedTabId === workTab
    checks.session = chosen.count === 1 && chosen.wc.session === workSession && workSession !== source.wc.session
    checks.unrelated = chosen.s.windows[third.id].focusedTabId === source.tab.id
    await close(third)
    await close(second)
    await invoke('tab.activate', { tabId: workTab })
    await invoke('peek.open', { url: base + '/draft' })
    const draft = await loaded(shell, '/draft')
    await draft.wc.executeJavaScript('window.draft = "keep"')
    deliver('/work/visible')
    const incoming = await loaded(shell, '/work/visible')
    checks.foreground = incoming.count === 1 && !!incoming.owner && !incoming.owner.peekTabId && incoming.owner.focusedTabId === incoming.tab.id
    checks.draft = incoming.s.windows[regular.id].peekTabId === draft.tab.id && incoming.s.windows[regular.id].focusedTabId === workTab &&
      !draft.wc.isDestroyed() && await draft.wc.executeJavaScript('window.draft === "keep"')
    if (incoming.owner && incoming.owner.id !== regular.id) {
      checks.bothVisible = await visible(incoming.wc, incoming.owner) && await visible(draft.wc, incoming.s.windows[regular.id])
      if (dir) req('node:fs').writeFileSync(dir + '/incoming.png', await require('./capture-view.cjs')(incoming.wc))
      await close(BaseWindow.fromId(incoming.owner.id))
    }
    await invoke('overlay.close')
    await wait(350)
    await invoke('space.activate', { spaceId: peer })
    await invoke('tab.new', { url: base + '/parent' })
    await invoke('peek.open', { url: base + '/preview' })
    const preview = await loaded(shell, '/preview')
    await visible(preview.wc, regular)
    await click(preview.wc, '/work/from-preview')
    const followed = await loaded(shell, '/work/from-preview')
    checks.fromPreview = followed.owner?.activeSpaceId === work && !followed.owner.peekTabId && followed.count === 1
    await invoke('overlay.close')
    await wait(250)
    const stale = linkAction(followed.wc, '/old-menu')
    await invoke('command.run', { id: 'space.new' })
    const draftSpace = (await invoke('state.get')).spaces.find(sp => sp.draft)
    if (!draftSpace || draftSpace.returnTo !== work) throw Error('Expected draft opened from Work')
    await invoke('space.update', { spaceId: draftSpace.id, profileId: first.spaces[0].profileId })
    await wait(250)
    stale()
    await wait(150)
    checks.staleMenu = !Object.values((await invoke('state.get')).tabs).some(t => t.url === base + '/old-menu')
    const floating = await open(req, 'little', () => deliver('/mini/during-draft'))
    const floatingPage = await loaded(shell, '/mini/during-draft')
    checks.draftLittle = floatingPage.wc.session === workSession && floating.state.windows[floating.win.id].profileId === profileId
    await close(floating.win)
    deliver('/during-draft')
    const during = await loaded(shell, '/during-draft')
    checks.draftWindow = during.owner?.id !== regular.id && during.s.windows[regular.id].activeSpaceId === draftSpace.id
    checks.draftSession = during.tab.spaceId === work && during.wc.session === workSession
    const saved = await invoke('tab.new', { url: base + '/background-during-draft', background: true })
    await invoke('space.cancelDraft', { spaceId: draftSpace.id })
    const settled = await invoke('state.get')
    checks.afterCancel = settled.tabs[during.tab.id]?.spaceId === work && settled.tabs[saved]?.spaceId === work && settled.windows[regular.id].activeSpaceId === work
    if (during.owner && during.owner.id !== regular.id) await close(BaseWindow.fromId(during.owner.id))
    await invoke('space.activate', { spaceId: home })
    const parent = await invoke('tab.new', { url: base + '/home' })
    const menuPage = (await loaded(shell, '/home')).wc
    await visible(menuPage, regular)
    for (const kind of ['image', 'video', 'audio']) {
      const path = '/work/' + kind
      linkAction(menuPage, path, kind)()
      const result = await loaded(shell, path)
      checks[kind] = result.count === 1 && !result.owner && result.tab.spaceId === work && result.wc.session === workSession &&
        result.s.windows[regular.id].focusedTabId === parent && result.s.windows[regular.id].activeSpaceId === home
    }
    const staleAddress = linkAction(menuPage, '/work/stale-address', 'address')
    await invoke('tab.new', { url: base + '/same-profile' })
    await loaded(shell, '/same-profile')
    staleAddress()
    await wait(140)
    checks.staleAddress = !Object.values((await invoke('state.get')).tabs).some(t => t.url === base + '/work/stale-address')
    await invoke('tab.activate', { tabId: parent })
    await visible(menuPage, regular)
    linkAction(menuPage, '/work/address', 'address')()
    const routed = await loaded(shell, '/work/address')
    checks.address = routed.count === 1 && routed.owner?.activeSpaceId === work && routed.wc.session === workSession &&
      await routed.wc.executeJavaScript('window.opener === null')
    await invoke('space.activate', { spaceId: home })
    await invoke('tab.activate', { tabId: parent })
    await invoke('peek.open', { url: base + '/second-preview' })
    const example = await loaded(shell, '/second-preview')
    await visible(example.wc, regular)
    linkAction(example.wc, '/work/background')()
    const behind = await loaded(shell, '/work/background')
    checks.background = !behind.owner && behind.tab.spaceId === work && behind.wc.session === workSession &&
      behind.s.windows[regular.id].peekTabId === example.tab.id && behind.s.windows[regular.id].activeSpaceId === home
    await click(example.wc, '/work/slow')
    await until(() => pending, 'slow route request')
    const waiting = (await invoke('state.get')).windows[regular.id]
    checks.pending = waiting.peekTabId === example.tab.id && waiting.activeSpaceId === home && waiting.focusedTabId === parent
    await click(example.wc, '/work/latest')
    const latest = await loaded(shell, '/work/latest')
    checks.crossProfile = latest.owner?.activeSpaceId === work && latest.owner.id === regular.id && !latest.owner.peekTabId &&
      latest.wc.session === workSession && await latest.wc.executeJavaScript('window.opener === null') && await visible(latest.wc, latest.owner)
    pending.end('<title>Window fixture</title>')
    const late = await loaded(shell, '/work/slow')
    checks.noSteal = !late.owner && late.s.windows[regular.id].focusedTabId === latest.tab.id
    await invoke('space.activate', { spaceId: home })
    // Adding a split explicitly must keep the live page, even if expanding
    // the preview normally would have opened it with different cookies.
    await invoke('peek.open', { url: base + '/work/keep-split' })
    const toSplit = await loaded(shell, '/work/keep-split')
    await invoke('split.add', { tabId: toSplit.tab.id, withTabId: parent })
    const split = await invoke('state.get')
    checks.splitStays = split.windows[regular.id].activeSpaceId === home && !split.windows[regular.id].peekTabId &&
      split.splits[split.tabs[parent].splitId]?.tabIds.includes(toSplit.tab.id) === true &&
      !toSplit.wc.isDestroyed() && toSplit.wc.session === homeSession && split.tabs[toSplit.tab.id].webContentsId === toSplit.wc.id
    if (checks.splitStays) await invoke('split.remove', { tabId: parent })
    await invoke('space.activate', { spaceId: home })
    await invoke('peek.open', { url: base + '/work/explicit' })
    const toExpand = await loaded(shell, '/work/explicit')
    await invoke('peek.expand')
    const expanded = await loaded(shell, '/work/explicit')
    checks.directExpand = expanded.wc.session === workSession && expanded.tab.id !== toExpand.tab.id && expanded.owner?.activeSpaceId === work
    await invoke('space.activate', { spaceId: home })
    const mini = await open(req, 'little', () => deliver('/mini/start'))
    const start = await loaded(mini.shell, '/mini/start')
    const overlay = id => webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay') && URL.parse(w.getURL()).searchParams.get('windowId') === String(id))
    const edit = async (sender, owner) => {
      await call(sender, 'command.run', { id: 'tab.new' })
      const picker = await until(() => overlay(owner.id), 'picker')
      const value = () => picker.executeJavaScript('document.activeElement?.value')
      await until(async () => await value() === '', 'fresh field')
      await picker.insertText('unfinished query')
      await until(async () => await value() === 'unfinished query', 'draft')
      await wait(140)
      return async () => owner.contentView.children.some(v => v.webContents === picker && v.getVisible()) && await value() === 'unfinished query'
    }
    const editing = await edit(shell, regular)
    const before = (await invoke('state.get')).windows[regular.id].focusedTabId
    const follow = async path => {
      await visible(start.wc, mini.win)
      const throttle = start.wc.getBackgroundThrottling()
      start.wc.debugger.attach()
      try {
        if (throttle) start.wc.setBackgroundThrottling(false)
        await until(() => start.wc.executeJavaScript('document.visibilityState === "visible"'), 'visible Little page')
        const point = await start.wc.executeJavaScript(`(() => {
          const anchor = document.querySelector('a')
          anchor.href = ${JSON.stringify(path)}
          window.clickedPath = null
          anchor.addEventListener('click', event => {
            if (event.isTrusted) window.clickedPath = anchor.pathname
          }, { once: true })
          const box = anchor.getBoundingClientRect()
          return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
        })()`)
        await start.wc.debugger.sendCommand('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point })
        await until(() => start.wc.executeJavaScript('document.querySelector("a").matches(":hover")'), 'Little link hover ' + path)
        for (const type of ['mousePressed', 'mouseReleased']) {
          await start.wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
        }
        await until(async () => await start.wc.executeJavaScript('window.clickedPath') === path, 'trusted Little link click ' + path)
      } finally {
        start.wc.debugger.detach()
        if (throttle) start.wc.setBackgroundThrottling(true)
      }
    }
    await follow('/ordinary')
    const ordinary = await loaded(shell, '/ordinary')
    checks.ordinaryDelivery = ordinary.owner?.kind === 'main' && ordinary.owner.activeSpaceId === home &&
      ordinary.wc.session === start.wc.session && ordinary.count === 1 && await visible(ordinary.wc, ordinary.owner)
    checks.ordinaryDraft = ordinary.owner?.id !== regular.id && ordinary.s.windows[regular.id].focusedTabId === before && await editing()
    if (checks.ordinaryDraft && dir) req('node:fs').writeFileSync(dir + '/little-draft.png', await require('./capture-view.cjs')(overlay(regular.id)))
    if (ordinary.owner && ordinary.owner.id !== regular.id) {
      regular.emit('focus')
      await follow('/ordinary-again')
      const again = await loaded(shell, '/ordinary-again')
      checks.reuseSameSpace = again.owner?.id === ordinary.owner.id && again.wc.session === homeSession && await editing()
      await close(BaseWindow.fromId(ordinary.owner.id))
    }
    linkAction(start.wc, '/ordinary-background')()
    const menuBackground = await loaded(shell, '/ordinary-background')
    checks.ordinaryBackground = !menuBackground.owner && menuBackground.wc.session === homeSession && menuBackground.tab.spaceId === home &&
      menuBackground.s.windows[regular.id].focusedTabId === before && await editing()
    await invoke('overlay.close')
    await call(mini.shell, 'peek.open', { url: base + '/little-preview' })
    const littlePreview = await loaded(mini.shell, '/little-preview')
    await visible(littlePreview.wc, mini.win)
    pending = null
    await click(littlePreview.wc, '/work/pending')
    await until(() => pending, 'pending Little OpenArc link')
    await invoke('space.activate', { spaceId: peer })
    await invoke('space.activate', { spaceId: home })
    pending.end('<title>Window fixture</title>')
    const delayed = await loaded(shell, '/work/pending')
    checks.littleNoSteal = !delayed.owner && delayed.wc.session === workSession && delayed.s.windows[regular.id].activeSpaceId === home &&
      delayed.s.windows[mini.win.id].peekTabId === littlePreview.tab.id
    await click(littlePreview.wc, '/work/redirect')
    const redirected = await loaded(shell, '/mini/redirected')
    checks.littleRedirect = redirected.count === 1 && redirected.tab.spaceId === work && redirected.wc.session === workSession &&
      redirected.owner?.id === regular.id && await visible(redirected.wc, redirected.owner)
    const original = (await call(mini.shell, 'state.get')).windows[mini.win.id]
    checks.littleReturned = !original.peekTabId && original.focusedTabId === start.tab.id && start.wc.session === homeSession
    if (original.peekTabId) await call(mini.shell, 'peek.close')
    await close(regular)
    linkAction(start.wc, '/work/menu')()
    const menu = await loaded(mini.shell, '/work/menu')
    checks.menuRoute = menu.tab.spaceId === work && menu.tab.profileId === profileId && menu.wc.session === workSession
    checks.firstVisible = menu.owner?.kind === 'main' && menu.owner.focusedTabId === menu.tab.id && menu.count === 1
    checks.originalMini = menu.s.windows[mini.win.id].focusedTabId === start.tab.id && start.wc.session === homeSession
    linkAction(start.wc, '/work/another')()
    const another = await loaded(mini.shell, '/work/another')
    checks.keepCurrent = another.tab.spaceId === work && another.wc.session === workSession &&
      !another.owner && another.s.windows[menu.owner.id].focusedTabId === menu.tab.id
    // Advance only the idle timer created for this background Little window.
    await call(mini.shell, 'settings.update', { archiveLittleArcsAfter: '1h' })
    const schedule = globalThis.setTimeout
    let expire
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = schedule(fn, ms, ...args)
      if (Math.abs(ms - 3_600_000) < 1000) expire = () => {
        clearTimeout(timer)
        expire = undefined
        fn(...args)
      }
      return timer
    }
    try {
      const nestedWindow = await open(req, 'little', () => linkAction(start.wc, '/mini/nested')())
      const nested = await loaded(mini.shell, '/mini/nested')
      checks.nestedLittle = nested.owner?.kind === 'little' && nested.owner.id === nestedWindow.win.id && nested.wc.session === homeSession &&
        nested.s.windows[mini.win.id].focusedTabId === start.tab.id
      checks.backgroundTimer = !!expire
      const draftVisible = await edit(nestedWindow.shell, nestedWindow.win)
      nestedWindow.win.emit('blur')
      if (!expire || nestedWindow.win.isFocused()) throw Error('Expected idle Little window')
      expire()
      await wait(320)
      checks.littleEdit = !!expire && !nestedWindow.win.isDestroyed() && await draftVisible()
      if (checks.littleEdit) {
        await call(nestedWindow.shell, 'overlay.close')
        await wait(260)
        expire()
        await until(() => nestedWindow.win.isDestroyed(), 'idle archive after draft')
        checks.littleArchived = (await call(mini.shell, 'state.get')).archive.some(t => t.reason === 'little' && t.url === base + '/mini/nested')
      }
    } finally {
      globalThis.setTimeout = schedule
    }
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
