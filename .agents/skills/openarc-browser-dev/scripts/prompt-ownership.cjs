// Local mock devices only. Verify both the native overlay and the page's result when ownership changes.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, systemPreferences: os } = req('electron')
  const flag = name => app.commandLine.hasSwitch(name)
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !flag('oa-isolated-test') || !flag('use-mock-keychain') || !flag('use-fake-device-for-media-stream') || flag('use-fake-ui-for-media-stream')) throw Error('Requires isolated process with fake devices')
  const delay = ms => new Promise(ok => setTimeout(ok, ms))
  const until = async (label, test) => {
    for (let i = 0; i < 100; i++) {
      const result = await test()
      if (result) return result
      await delay(45)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const ui = (view, id) => webContents.getAllWebContents().find(w => {
    const params = URL.parse(w.getURL())?.searchParams
    return params?.get('view') === view && (!id || params.get('windowId') === String(id))
  })
  const slot = (win, wc) => win.contentView.children.find(v => v.webContents === wc && v.getVisible() && v.getBounds().width)
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const shell = ui('shell')
  const card = ui('overlay')
  const win = BaseWindow.getAllWindows().find(w => slot(w, shell))
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const before = await state()
  if (!win || Object.keys(before.tabs).length !== 0) throw Error('Expected a fresh development window')
  const originalSpace = before.windows[win.id].activeSpaceId
  const server = req('node:http').createServer((_request, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<title>Origin owner</title><main>Camera prompt ownership</main>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  const previous = { getMediaAccessStatus: os.getMediaAccessStatus, askForMediaAccess: os.askForMediaAccess }
  const checks = {}
  const samples = {}
  try {
    os.getMediaAccessStatus = () => 'granted'
    os.askForMediaAccess = async () => false
    const tabId = await act('tab.new', { url: url + '/a' })
    const page = await until('camera origin', async () => {
      const wc = webContents.fromId((await state()).tabs[tabId]?.webContentsId ?? -1)
      return wc && slot(win, wc) && wc.getTitle() === 'Origin owner' && wc
    })
    await card.executeJavaScript('window.offRequest = window.openarc.on("overlay", s => { window.cardState = s }); true')
    const request = (target = page) => target.executeJavaScript(`(() => {
      window.answer = ''
      navigator.mediaDevices.getUserMedia({ video: true }).then(s => {
        s.getTracks().forEach(t => t.stop())
        window.answer = 'allowed'
      }, e => { window.answer = e.name })
    })()`, true)
    const visible = () => card.executeJavaScript('window.cardState?.permission?.permission==="camera" && document.body.innerText.includes("Not Now") && window.cardState')
    const prompt = async label => {
      await request()
      const info = await until(label, visible)
      await delay(240)
      return info
    }
    const settled = async label => {
      const result = await until(label, () => page.executeJavaScript('window.answer'))
      samples[label] = result
      return result === 'NotAllowedError'
    }
    const unchanged = async () => (await act('site.permissions', { tabId })).find(p => p.permission === 'camera')?.setting === 'ask'
    const forged = id => invoke(card, 'permission.respond', { requestId: id, allow: true, remember: true })
    const initial = await prompt('first camera')
    const id = initial.permission.requestId
    checks.owner = initial.tabId === tabId && initial.permission.origin === url
    const extra = await act('space.new', { name: 'Other', icon: 'circle' })
    await until('blank Space', async () => (await state()).windows[win.id].activeSpaceId === extra && !slot(win, page))
    checks.spaceCancel = await settled('changing Space')
    await forged(id)
    checks.spaceUnchanged = !await visible() && await unchanged()
    await act('space.activate', { spaceId: originalSpace })
    await until('return to page', () => slot(win, page))
    const otherId = await act('tab.new', { url: url + '/b' })
    const other = await until('different tab', async () => {
      const wc = webContents.fromId((await state()).tabs[otherId]?.webContentsId ?? -1)
      return wc && slot(win, wc) && wc.getTitle() === 'Origin owner' && wc
    })
    await request()
    await delay(350)
    checks.backgroundDoesNotCoverPage = !await visible() && !slot(win, card)
    await act('tab.activate', { tabId })
    await until('visible again', () => slot(win, page))
    await delay(250)
    // A renderer may defer a request until visible. It still requires a fresh answer.
    if (await visible()) await act('overlay.close')
    checks.backgroundNoGrant = await settled('background request') && await unchanged()
    await act('split.add', { tabId, withTabId: otherId, direction: 'row' })
    await act('tab.focusPane', { tabId: otherId })
    await until('both panes', () => slot(win, page) && slot(win, other))
    await delay(400)
    const split = await prompt('split camera')
    const bounds = slot(win, page).getBounds()
    samples.split = { anchor: split.anchor, bounds }
    checks.splitUsesRequestingPane = split.tabId === tabId && Math.abs(split.anchor.x - bounds.x - 12) <= 1
    req('node:fs').writeFileSync(dir + '/split-prompt.png', await require('./capture-view.cjs')(card))
    await forged(id)
    checks.oldAnswerRejected = !!(await visible()) && await unchanged()
    await act('overlay.close')
    checks.splitCancel = await settled('split dismissal')
    await act('tab.close', { tabId: otherId })
    await until('single pane', () => slot(win, page) && !slot(win, other))
    const stalled = await prompt('stalled permission')
    await act('overlay.open', { ...stalled, permission: { ...stalled.permission, permission: 'microphone', requestId: 'queued-test-request' } })
    card.emit('unresponsive')
    checks.stallDetached = !slot(win, card)
    if (!checks.stallDetached) {
      await act('overlay.close')
      await act('overlay.close')
    }
    checks.stallDenied = await settled('stalled card')
    await forged(stalled.permission.requestId)
    card.emit('responsive')
    await delay(350)
    checks.stallCleared = !slot(win, card) && await unchanged() && await card.executeJavaScript('!window.cardState')
    const closingId = await act('tab.new', { url: url + '/verify' })
    const owner = async () => {
      const w = await state()
      const wc = webContents.fromId(w.tabs[w.windows[win.id].focusedTabId]?.webContentsId ?? -1)
      return wc && slot(win, wc) && wc.getURL() === url + '/verify' && wc.getTitle() === 'Origin owner' && wc
    }
    const closing = await until('closing prompt owner', owner)
    await request(closing)
    const leavingId = (await until('before closing', visible)).permission.requestId
    await act('tab.close', { tabId: closingId })
    await until('orphaned prompt removed', () => closing.isDestroyed() && !slot(win, card))
    await act('command.run', { id: 'tab.reopenClosed' })
    const reopened = await until('reopened owner', owner)
    await request(reopened)
    const fresh = await until('prompt after reopening', visible)
    await forged(leavingId)
    checks.reopenedOwner = fresh.permission.requestId !== leavingId && !!await visible() && await unchanged()
    await act('overlay.close')
    checks.reopenedCancel = await until('fresh request canceled', () => reopened.executeJavaScript('window.answer')) === 'NotAllowedError'
    await act('tab.close', { tabId: fresh.tabId })
    await until('initial owner selected', () => slot(win, page) && !slot(win, card))
    // A Favorite transfers one live document. Today GETs keep separate owners below.
    await act('tab.favorite', { tabId })
    await act('tab.activate', { tabId })
    await act('command.run', { id: 'window.new' })
    const next = await until('blank window', () => BaseWindow.getAllWindows().find(w => w !== win && w.isVisible() && ui('shell', w.id)))
    const nextShell = ui('shell', next.id)
    await until('second shell ready', () => nextShell.executeJavaScript('!!window.openarc'))
    await delay(350)
    const first = await prompt('window camera')
    await invoke(nextShell, 'tab.activate', { tabId })
    await until('shared handoff', () => slot(next, page) && !slot(win, page))
    checks.handoffCancel = await settled('shared handoff')
    await forged(first.permission.requestId)
    checks.handoffNoGrant = !await visible() && await unchanged()
    win.emit('focus')
    await until('restore shared tab', () => slot(win, page))
    await act('overlay.open', { kind: 'siteControls', tabId, anchor: { x: 25, y: 30, width: 16, height: 18 } })
    await until('site controls', () => card.executeJavaScript('window.cardState?.kind === "siteControls"'))
    next.emit('focus')
    await until('release tools', () => slot(next, page) && !slot(win, card))
    win.emit('focus')
    await until('reacquire', () => slot(win, page))
    checks.toolsDiscarded = !slot(win, card)

    const sharedId = await act('tab.new', { url: url + '/today' })
    const documentIn = async (owner, shell) => {
      const wc = webContents.fromId((await invoke(shell, 'state.get')).tabs[sharedId]?.webContentsId ?? -1)
      return wc && slot(owner, wc) && !wc.isLoadingMainFrame() && wc.getTitle() === 'Origin owner' && wc
    }
    const primary = await until('first Today page', () => documentIn(win, shell))
    await request(primary)
    const primaryRequest = (await until('first Today prompt', visible)).permission.requestId
    await invoke(nextShell, 'tab.activate', { tabId: sharedId })
    const peer = await until('second Today page', () => documentIn(next, nextShell))
    const peerCard = ui('overlay', next.id)
    await peerCard.executeJavaScript('window.openarc.on("overlay", s => { window.current = s }); true')
    checks.todayOwner = peer !== primary && !!slot(win, primary) && (await visible())?.permission.requestId === primaryRequest
    await invoke(peerCard, 'permission.respond', { requestId: primaryRequest, allow: true, remember: true })
    checks.todayOtherAnswerIgnored = !!await visible() && await unchanged() && await primary.executeJavaScript('window.answer === ""')
    await act('overlay.close')
    checks.todayDismiss = await until('first Today dismissal', () => primary.executeJavaScript('window.answer')) === 'NotAllowedError'
    await until('first Today prompt exit animation', () => !slot(win, card))
    await request(peer)
    const peerRequest = await until('second Today prompt', () => peerCard.executeJavaScript('window.current?.permission?.requestId && document.body.innerText.includes("Not Now") && window.current.permission.requestId'))
    checks.todayPeer = peerRequest !== primaryRequest && !!slot(next, peerCard) && !slot(win, card)
    await forged(peerRequest)
    checks.todayFirstAnswerIgnored = !!slot(next, peerCard) && await unchanged() && await peer.executeJavaScript('window.answer === ""')
    next.close()
    await until('close window with pending prompt', () => next.isDestroyed() && peer.isDestroyed())
    checks.todayClose = await documentIn(win, shell) === primary && !slot(win, card) && await unchanged()
    await card.executeJavaScript('window.offRequest()')
    const incognito = async () => {
      const known = new Set(BaseWindow.getAllWindows())
      await act('app.newWindow', { incognito: true })
      const owner = await until('new private window', () => BaseWindow.getAllWindows().find(w => !known.has(w) && w.isVisible() && ui('shell', w.id)))
      const shell = ui('shell', owner.id)
      const overlay = await until('private overlay ready', () => {
        const view = ui('overlay', owner.id)
        return view && !view.isLoadingMainFrame() && view
      })
      await invoke(shell, 'overlay.close')
      return { owner, shell, overlay }
    }
    const a = await incognito()
    const b = await incognito()
    const target = await invoke(a.shell, 'tab.new', { url: url + '/private-camera' })
    const camera = await until('private camera tab', async () => {
      const wc = webContents.fromId((await invoke(a.shell, 'state.get')).tabs[target]?.webContentsId ?? -1)
      return wc && slot(a.owner, wc) && wc.getTitle() === 'Origin owner' && wc
    })
    await a.overlay.executeJavaScript('window.openarc.on("overlay", s => { window.current = s }); true')
    await request(camera)
    const pending = await until('pending private permission', () => a.overlay.executeJavaScript('window.current?.permission?.requestId && document.body.innerText.includes("Not Now") && window.current.permission.requestId'))
    await invoke(b.shell, 'browser.setPermission', { origin: url, permission: 'camera', setting: 'block' })
    const answer = await until('private rejection on block', () => camera.executeJavaScript('window.answer'))
    await until('old card removed', () => !slot(a.owner, a.overlay))
    await invoke(a.overlay, 'permission.respond', { requestId: pending, allow: true, remember: true })
    checks.siblingBlock = answer === 'NotAllowedError' &&
      (await invoke(b.shell, 'browser.permissions')).some(p => p.origin === url && p.permission === 'camera' && p.setting === 'block')
    checks.privateScope = await unchanged()
    a.owner.close()
    b.owner.close()
    await until('private windows gone', () => a.owner.isDestroyed() && b.owner.isDestroyed())
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    Object.assign(os, previous)
    server.close()
  }
}
