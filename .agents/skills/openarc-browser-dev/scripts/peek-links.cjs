const startup = require('./wait-for-startup.cjs')

module.exports = async (req) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain', 'disable-background-networking'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires the isolated loopback runner')
  const shell = webContents.getAllWebContents().find(wc => URL.parse(wc.getURL())?.searchParams.get('view') === 'shell')
  const main = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (!main || Object.keys(initial.windows).length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires one blank window')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    const end = performance.now() + 4500
    do {
      const value = await read(await state())
      if (value) return value
      await wait(40)
    } while (performance.now() < end)
    throw Error('Timed out waiting for ' + label)
  }
  const view = wc => main.contentView.children.find(v => v.webContents === wc && v.getVisible() && v.getBounds().x >= 0)
  // Sending input directly to a WebContents would also work through an intervening native view.
  const hit = (wc, point) => {
    const b = view(wc)?.getBounds()
    if (!b) return
    const x = b.x + (point?.x ?? b.width / 2)
    const y = b.y + (point?.y ?? b.height / 2)
    return main.contentView.children.findLast(v => {
      const r = v.getBounds()
      return v.getVisible() && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    })?.webContents
  }
  const page = (s, id, url) => {
    const tab = s.tabs[id]
    const wc = webContents.fromId(tab?.webContentsId ?? -1)
    return wc && !tab.failure && !tab.crashed && !wc.isLoadingMainFrame() && wc.getURL() === url && wc.getTitle() === new URL(url).pathname && wc
  }
  const hits = []
  const servers = []
  const pending = new Map()
  const listen = async body => {
    const server = req('node:http').createServer((request, response) => {
      if (['/attachment', '/closing', '/delayed', '/older', '/newer'].includes(request.url)) {
        pending.set(request.url, response)
        return
      }
      if (request.url === '/reply') return response.writeHead(200, { 'Content-Type': 'text/html' }).end(
        '<!doctype html><title>Reply</title><script>window.opener?.postMessage("verified", location.origin)</script>')
      if (!['/parent', '/peek', '/child'].includes(request.url)) return response.writeHead(404).end()
      hits.push(request.url.slice(1))
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      response.end('<!doctype html><title>' + request.url + '</title>' + body)
    })
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    servers.push(server)
    return 'http://127.0.0.1:' + server.address().port
  }
  const checks = {}
  const observations = {}
  try {
    const target = await listen('<h1>Child document</h1>')
    const base = await listen('<a style="display:block;margin:90px;padding:30px" target="_blank" href="' + target + '/child">Open child</a>')
    const parentId = await act('tab.new', { url: base + '/parent' })
    const parent = await startup('parent', async () => page(await state(), parentId, base + '/parent'))
    const exposedLink = (source, key) => until(key + ' exposed link', async () => {
      const p = await source.executeJavaScript(`(() => {
        const a = document.querySelector('a')
        const b = a.getBoundingClientRect()
        const x = Math.round(b.left + b.width / 2)
        const y = Math.round(b.top + b.height / 2)
        return document.elementFromPoint(x, y) === a && { x, y }
      })()`)
      return p && hit(source, p) === source && p
    })
    for (const peek of [false, true]) for (const cmd of [false, true]) {
      const key = (peek ? 'peek' : 'tab') + (cmd ? 'CmdClick' : 'Click')
      await until('parent visible', () => hit(parent) === parent)
      if (peek) await act('peek.open', { url: base + '/peek' })
      const before = await state()
      const previewId = before.windows[main.id].peekTabId
      const source = peek ? await until('preview', s => page(s, previewId, base + '/peek')) : parent
      const point = await exposedLink(source, key)
      const start = hits.length
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) source.sendInputEvent({ type, ...point, button: 'left', clickCount: 1, modifiers: cmd ? ['meta'] : [] })
      const childId = await until(key + ' child', s => Object.keys(s.tabs).find(id => !before.tabs[id] && page(s, id, target + '/child')))
      // Let a foreground change dismiss the preview, including its exit animation.
      await wait(450)
      const s = await state()
      const w = s.windows[main.id]
      const child = page(s, childId, target + '/child')
      const label = id => id === parentId ? 'parent' : id === childId ? 'child' : peek && id === previewId ? 'peek' : null
      const top = hit(child) ?? hit(source)
      const visible = top === child ? 'child' : top === parent ? 'parent' : peek && top === source ? 'peek' : null
      const active = label(w.activeTabBySpace[w.activeSpaceId])
      const focused = label(w.focusedTabId)
      checks[key + 'OneChild'] = Object.keys(s.tabs).filter(id => !before.tabs[id]).length === 1 && hits.slice(start).join() === 'child' && !!child && await child.executeJavaScript('window.opener === null')
      const obs = observations[key] = { active, focused, visible, title: main.getTitle(), peekOpen: !!w.peekTabId, childAttached: !!view(child) }
      const prior = hits.length
      await act('command.run', { id: 'tab.reload' })
      obs.reload = await until(key + ' reload', () => hits[prior])
      checks[key + 'ReloadVisible'] = obs.reload === visible
      if (cmd) checks[key + 'Background'] = active === 'parent' && visible === (peek ? 'peek' : 'parent')
      else checks[key + 'SelectionVisible'] = active === 'child' && focused === 'child' && visible === 'child' &&
        main.getTitle() === '/child' && !w.peekTabId && (!peek || source.isDestroyed())
      if (w.peekTabId) {
        await act('peek.close')
        obs.afterDismiss = await until('preview dismissed', s => {
          if (s.windows[main.id].peekTabId) return false
          if (hit(child) === child) return 'child'
          if (hit(parent) === parent) return 'parent'
        })
        checks[key + 'DismissSelection'] = obs.afterDismiss === active
      }
      await act('tab.close', { tabId: childId })
      await until('child closed', s => !s.tabs[childId])
      await act('tab.activate', { tabId: parentId })
    }
    // The live opener must survive even when explicit expansion would route away.
    await act('settings.update', { linkRouting: { routes: [{ mode: 'all', conditions: [{ match: 'equals', value: base + '/peek' }], destination: 'little' }] } })
    for (const kind of ['scripted', 'blank']) {
      await act('peek.open', { url: base + '/peek' })
      const before = await state()
      const preview = before.windows[main.id].peekTabId
      const source = await until('scripted preview', s => page(s, preview, base + '/peek'))
      const point = await source.executeJavaScript(`(() => {
        const link = document.querySelector('a')
        addEventListener('message', e => {
          if (e.origin === location.origin && e.source === window.child) window.reply = e.data
        })
        link.onclick = e => {
          e.preventDefault()
          window.child = window.open(${JSON.stringify(kind === 'blank' ? '' : '/reply')}, 'login')
          if (window.child && ${kind === 'blank'}) child.document.write('<title>Receipt</title>Receipt')
        }
        const r = link.getBoundingClientRect()
        return { x: Math.floor(r.left + 12), y: Math.floor(r.top + 12) }
      })()`)
      await until('scripted link', () => hit(source, point) === source)
      for (const type of ['mouseDown', 'mouseUp']) source.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
      const id = await until(kind + ' child tab', s => Object.keys(s.tabs).find(id => !before.tabs[id]))
      const child = await until(kind + ' child visible', s => {
        const wc = webContents.fromId(s.tabs[id]?.webContentsId ?? -1)
        return wc && hit(wc) === wc && wc.getTitle() === (kind === 'blank' ? 'Receipt' : 'Reply') && wc
      })
      const current = await state()
      const win = current.windows[main.id]
      checks[kind + 'Opener'] = !source.isDestroyed() && !win.peekTabId && win.activeTabBySpace[win.activeSpaceId] === id &&
        current.tabs[preview]?.webContentsId === source.id && current.tabs[preview].windowScope === null && current.tabs[id].canGoBack &&
        await child.executeJavaScript('!!window.opener') && await source.executeJavaScript(kind === 'blank' ? '!!window.child' : 'window.reply === "verified"')
      if (source.isDestroyed()) await act('tab.close', { tabId: id })
      else await source.executeJavaScript('window.child.close()')
      await until('scripted child closed', s => !s.tabs[id])
      checks[kind + 'Return'] = !source.isDestroyed() && hit(source) === source
      if (!source.isDestroyed()) await act('tab.close', { tabId: preview })
      await until('scripted parent restored', () => hit(parent) === parent)
    }
    await act('settings.update', { linkRouting: { routes: [] } })
    const fs = req('node:fs')
    const root = fs.realpathSync(app.getPath('userData'))
    if (root !== fs.realpathSync(app.commandLine.getSwitchValue('user-data-dir'))) throw Error('Wrong test profile')
    const dir = fs.mkdtempSync(root + '/test-download-')
    await act('settings.update', { downloadPath: dir, askWhereToSave: false })
    const { settings } = await state()
    if (settings.downloadPath !== dir || settings.askWhereToSave) throw Error('Downloads not isolated')
    for (const path of ['/attachment', '/closing', '/older', '/delayed']) {
      await act('peek.open', { url: base + '/peek' })
      const before = await state()
      const preview = before.windows[main.id].peekTabId
      const source = await until('preview ready', s => page(s, preview, base + '/peek'))
      const p = await source.executeJavaScript(`(() => {
        const link = document.querySelector('a')
        link.href = ${JSON.stringify(target + path)}
        const r = link.getBoundingClientRect()
        return { x: Math.floor(r.left + 12), y: Math.floor(r.top + 12) }
      })()`)
      await until('visible link', () => hit(source, p) === source)
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) source.sendInputEvent({ type, ...p, button: 'left', clickCount: 1 })
      const child = await until('pending child', s => pending.has(path) && Object.keys(s.tabs).find(id => !before.tabs[id]))
      const response = pending.get(path)
      const w = (await state()).windows[main.id]
      checks[path.slice(1) + 'Pending'] = w.peekTabId === preview && w.activeTabBySpace[w.activeSpaceId] === parentId && hit(source, p) === source
      if (path === '/attachment') {
        response.writeHead(200, { 'Content-Disposition': 'attachment; filename="local.txt"', 'Content-Type': 'application/octet-stream' }).end('fixture')
        const out = dir + '/local.txt'
        await until('attachment saved', s => !s.tabs[child] && fs.existsSync(out))
        const current = (await state()).windows[main.id]
        checks.attachmentPreservesSource = fs.readFileSync(out, 'utf8') === 'fixture' && current.peekTabId === preview &&
          current.activeTabBySpace[current.activeSpaceId] === parentId && hit(source, p) === source
      } else if (path === '/older') {
        await source.executeJavaScript('document.querySelector("a").href = ' + JSON.stringify(target + '/newer'))
        for (const type of ['mouseDown', 'mouseUp']) source.sendInputEvent({ type, ...p, button: 'left', clickCount: 1 })
        const newest = await until('second child', s => pending.has('/newer') && Object.keys(s.tabs).find(id => id !== child && !before.tabs[id]))
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>/older</title>')
        await until('older child', s => page(s, child, target + path))
        checks.olderKeptBehind = (await state()).windows[main.id].peekTabId === preview && hit(source, p) === source
        pending.get('/newer').writeHead(200, { 'Content-Type': 'text/html' }).end('<title>/newer</title>')
        const latest = await until('latest response', s => page(s, newest, target + '/newer'))
        await until('newest child visible', () => hit(latest) === latest)
        const current = (await state()).windows[main.id]
        checks.latestChoice = current.focusedTabId === newest && current.activeTabBySpace[current.activeSpaceId] === newest && !current.peekTabId
        await act('tab.close', { tabId: child })
        await act('tab.close', { tabId: newest })
      } else if (path === '/closing') {
        await act('peek.close')
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>/closing</title>')
        await until('child committed while dismissing', s => !s.windows[main.id].peekTabId && page(s, child, target + path))
        const current = (await state()).windows[main.id]
        checks.closingKeepsParent = current.activeTabBySpace[current.activeSpaceId] === parentId && current.focusedTabId === parentId
        await act('tab.close', { tabId: child })
      } else {
        await act('peek.close')
        await until('previous preview dismissed', s => !s.windows[main.id].peekTabId)
        await act('peek.open', { url: base + '/peek' })
        const next = (await state()).windows[main.id].peekTabId
        const replacement = await until('replacement visible', s => {
          const wc = page(s, next, base + '/peek')
          return wc && hit(wc) === wc && wc
        })
        response.writeHead(200, { 'Content-Type': 'text/html' }).end('<title>/delayed</title>')
        await until('late child response', s => page(s, child, target + path))
        const current = (await state()).windows[main.id]
        checks.lateChildKeepsNewPreview = current.peekTabId === next && current.activeTabBySpace[current.activeSpaceId] === parentId &&
          hit(replacement) === replacement && !view(webContents.fromId((await state()).tabs[child].webContentsId))
        await act('tab.close', { tabId: child })
      }
      if ((await state()).windows[main.id].peekTabId) await act('peek.close')
      await until('parent restored', s => !s.windows[main.id].peekTabId && hit(parent) === parent)
    }
    // Keep the same outbound redirect across all three source locations.
    const session = parent.session
    const destination = 'https://models.example.test/child'
    session.protocol.handle('https', request => {
      const url = new URL(request.url)
      if (url.hostname === 'links.example.org') return Response.redirect(destination, 301)
      return new Response('<title>' + url.pathname + '</title><a href="https://links.example.org/test" target="_blank" rel="noopener noreferrer nofollow" style="display:block;padding:24px">Model</a>', { headers: { 'Content-Type': 'text/html' } })
    })
    try {
      for (const [location, shift] of [['today', false], ['pinned', false], ['favorite', false], ['today', true]]) {
        const url = 'https://social.example.com/post'
        const id = await act('tab.new', { url })
        const wc = await until('test post', s => page(s, id, url))
        if (location !== 'today') await act(location === 'favorite' ? 'tab.favorite' : 'tab.pin', { tabId: id })
        const before = await until('post visible', s => s.tabs[id]?.location === location && hit(wc) === wc && s)
        const point = await exposedLink(wc, location)
        for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1, modifiers: shift ? ['shift'] : [] })
        const child = await until(location + (shift ? ' Shift' : '') + ' redirected link', s => Object.keys(s.tabs).find(k => !before.tabs[k] && page(s, k, destination)))
        const after = await until('destination visible', s => {
          const target = page(s, child, destination)
          return target && hit(target) === target && s
        })
        const win = after.windows[main.id]
        const active = win.activeTabBySpace[win.activeSpaceId]
        const peek = shift || location !== 'today'
        const key = shift ? 'explicitShiftPeek' : location + (peek ? 'RedirectPeek' : 'RedirectTab')
        checks[key] = peek ? win.peekTabId === child && active === id : !win.peekTabId && active === child && after.tabs[child].windowScope === null
        if (win.peekTabId) await act('peek.close')
        else await act('tab.close', { tabId: child })
        await until('post restored', s => !s.tabs[child] && hit(wc) === wc)
      }
    } finally {
      session.protocol.unhandle('https')
    }
    return { checks, observations, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
  }
}
