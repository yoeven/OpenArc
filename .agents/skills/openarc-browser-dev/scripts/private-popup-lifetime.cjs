// Each Incognito window opens the same popup URLs. Identify each child by its actual opener.
module.exports = async req => {
  const { app, BaseWindow, BrowserWindow, webContents } = req('electron')
  if (app.isPackaged || process.env.OA_TEST_WINDOW !== 'desktop' || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires a disposable background instance')
  const all = () => webContents.getAllWebContents()
  const view = (role, id) => all().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === role && (!id || params.get('windowId') === String(id))
  })
  const root = view('shell')
  const invoke = (shell, ...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = shell => invoke(shell, 'state.get')
  const initial = await state(root)
  if (Object.keys(initial.windows).length !== 1 || initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start with a blank regular window')
  const until = async (label, read) => {
    let timer
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Timed out waiting for ' + label)), 8000) })
    try {
      while (true) {
        const value = await Promise.race([timeout, read()])
        if (value) return value
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    } finally {
      clearTimeout(timer)
    }
  }
  const cookies = new Map()
  const server = req('node:http').createServer((request, response) => {
    if (request.url.startsWith('/embedded-')) {
      cookies.set(request.url, request.headers.cookie ?? '')
      response.setHeader('Set-Cookie', 'oa_partitioned=ok; Path=/; SameSite=None; Secure; Partitioned')
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
    response.end(`<!doctype html><title>Private popup</title><link rel="icon" href="data:,">
      <button id="popup">Open popup</button><button id="detached">Open without opener</button>
      <dialog><input></dialog>
      <script>
        window.received = []
        document.querySelector('#popup').onclick = () => {
          window.child = window.open(location.pathname === '/popup' ? '/nested' : '/popup', '_blank', 'popup,width=440,height=360')
        }
        document.querySelector('#detached').onclick = () => {
          window.open('/detached', '_blank', 'popup,width=440,height=360,noopener')
        }
        onmessage = event => {
          if (event.origin !== location.origin || event.source !== window.child) return
          if (location.pathname === '/popup') window.opener.postMessage(event.data, location.origin)
          else window.received.push(event.data)
        }
      </script>`)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const ready = (wc, path) => wc && !wc.isDestroyed() && wc.getURL() === origin + path && wc.getTitle() === 'Private popup' && !wc.isLoadingMainFrame()
  const created = new Set()
  const checks = {}
  const child = async (opener, path) => {
    let win
    const capture = popup => {
      win = popup
      created.add(popup)
    }
    const throttle = opener.getBackgroundThrottling()
    const own = !opener.debugger.isAttached()
    if (own) opener.debugger.attach('1.3')
    opener.once('did-create-window', capture)
    try {
      if (throttle) opener.setBackgroundThrottling(false)
      await until('visible opener for ' + path, () => opener.executeJavaScript('document.visibilityState === "visible"'))
      const button = path === '/detached' ? '#detached' : '#popup'
      const point = await opener.executeJavaScript(`(() => {
        const rect = document.querySelector('${button}').getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })()`)
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await opener.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
      await until(opener.getURL() + ' to open ' + path, () => win && !win.isDestroyed() && win.isVisible() && ready(win.webContents, path))
      const page = win.webContents
      if (BrowserWindow.fromWebContents(page) !== win || page.session !== opener.session || !await page.executeJavaScript('!window.openarc && !window.require')) throw Error('Wrong popup window or session for ' + path)
      return { win, page }
    } finally {
      if (!opener.isDestroyed()) {
        opener.removeListener('did-create-window', capture)
        if (own) opener.debugger.detach()
        if (throttle) opener.setBackgroundThrottling(true)
      }
    }
  }
  const message = async (tree, token) => {
    const data = JSON.stringify(token)
    await tree.nested.page.executeJavaScript('window.opener.postMessage(' + data + ', location.origin)')
    await until('message to ' + tree.name, () => tree.page.executeJavaScript('window.received.length > 0'))
    return tree.page.executeJavaScript('window.received.length === 1 && window.received.shift() === ' + data)
  }
  const tab = async (win, shell, path) => {
    const id = await invoke(shell, 'tab.new', { url: origin + path })
    const page = await until(path + ' page', async () => {
      const wc = webContents.fromId((await state(shell)).tabs[id]?.webContentsId ?? -1)
      return ready(wc, path) && win.contentView.children.some(v => v.webContents === wc && v.getVisible()) && wc
    })
    return { id, page }
  }
  const open = async name => {
    const prior = new Set(BaseWindow.getAllWindows())
    await invoke(root, 'app.newWindow', { incognito: true })
    const win = await until(name, () => BaseWindow.getAllWindows().find(w => !prior.has(w) && w.isVisible() && view('shell', w.id)))
    created.add(win)
    const shell = view('shell', win.id)
    await until(name + ' command bar', () => view('overlay', win.id)?.executeJavaScript('document.activeElement?.tagName === "INPUT"'))
    await invoke(shell, 'overlay.close')
    const path = '/' + name
    const { id, page } = await tab(win, shell, path)
    const snapshot = await state(shell)
    const owner = snapshot.windows[win.id]
    checks[name + 'Private'] = owner?.kind === 'incognito' && owner.profileId === initial.profiles[0].id && snapshot.tabs[id]?.windowScope === win.id && !page.session.isPersistent()
    const popup = await child(page, '/popup')
    const nested = await child(popup.page, '/nested')
    const detached = await child(page, '/detached')
    const tree = { name, win, shell, id, page, popup, nested, detached, children: [popup, nested, detached] }
    checks[name + 'Openers'] = await nested.page.executeJavaScript(`window.opener.child === window && window.opener.opener.child === window.opener &&
      window.opener.opener.location.pathname === ${JSON.stringify(path)}`) && await detached.page.executeJavaScript('window.opener === null')
    checks[name + 'Message'] = await message(tree, name)
    return tree
  }
  const close = async (tree, action) => {
    tree.win[action]()
    await until(action + ' of ' + tree.name + ' and its popups', () => tree.win.isDestroyed() && tree.shell.isDestroyed() && tree.page.isDestroyed() &&
      tree.children.every(c => c.win.isDestroyed() && c.page.isDestroyed()))
  }
  const memorySaver = async keeper => {
    const tree = await open('memory')
    const { win, shell, popup, nested, detached } = tree
    const idle = await tab(win, shell, '/idle')
    const front = await tab(win, shell, '/front')
    const memory = async () => (await invoke(shell, 'browser.tabMemory')).tabs
    const opener = rows => rows.find(t => t.tabId === tree.id)
    // Automatic maintenance uses the same sleepBlocker as the Memory usage list.
    const background = await until('two background tabs', async () => {
      const rows = await memory()
      const row = opener(rows)
      return row && !row.visible && row.sleepBlocker !== 'loading' && rows.find(t => t.tabId === idle.id)?.sleepBlocker === null && row
    })
    checks.automaticGuard = background.sleepBlocker === 'open popup'
    const unloaded = await invoke(shell, 'browser.unloadTab', {})
    await until('idle tab unloaded', () => idle.page.isDestroyed())
    checks.bulkGuard = unloaded === 1 && !tree.page.isDestroyed() && !front.page.isDestroyed() &&
      tree.children.every(c => !c.win.isDestroyed() && !c.page.isDestroyed()) && await message(tree, 'background')
    if (checks.bulkGuard) {
      popup.win.close()
      await until('nested popup teardown', () => [popup, nested].every(c => c.win.isDestroyed() && c.page.isDestroyed()))
      checks.oneChildLeft = !detached.win.isDestroyed() && opener(await memory())?.sleepBlocker === 'open popup' &&
        await invoke(shell, 'browser.unloadTab', {}) === 0 && !tree.page.isDestroyed()
      if (checks.oneChildLeft) {
        detached.win.close()
        await until('last popup closed', () => detached.win.isDestroyed() && detached.page.isDestroyed())
        checks.release = opener(await memory())?.sleepBlocker === null && await invoke(shell, 'browser.unloadTab', {}) === 1 &&
          await until('unload after last popup', () => tree.page.isDestroyed()) && (await state(shell)).tabs[tree.id]?.asleep === true
      }
    }
    const manual = await child(front.page, '/popup')
    const grandchild = await child(manual.page, '/nested')
    await invoke(shell, 'tab.close', { tabId: front.id })
    await until('explicit opener tab close', () => front.page.isDestroyed() && [manual, grandchild].every(c => c.win.isDestroyed() && c.page.isDestroyed()))
    checks.explicitClose = !win.isDestroyed() && !(await state(shell)).tabs[front.id] && await message(keeper, 'explicit')
    await close(tree, 'close')
  }
  try {
    await invoke(root, 'settings.update', { searchSuggestions: false })
    const first = await open('first')
    const keeper = await open('keeper')
    const session = keeper.page.session
    const embedded = origin.replace('127.0.0.1', 'localhost')
    await session.cookies.set({ url: embedded, name: 'oa_cross', value: 'private', secure: true, sameSite: 'no_restriction' })
    for (const name of ['popup', 'nested', 'detached']) {
      const wc = first[name].page
      const path = '/embedded-' + name
      await wc.executeJavaScript(`new Promise(resolve => {
        const frame = document.createElement('iframe')
        frame.src = '${embedded + path}'
        frame.onload = () => resolve(true)
        document.body.appendChild(frame)
      })`)
      const child = wc.mainFrame.frames.find(frame => frame.url === embedded + path)
      checks[name + 'Cookies'] = cookies.has(path) && !cookies.get(path).includes('oa_cross=') && await child.executeJavaScript(`(async () =>
        !document.cookie.includes('oa_cross=') && !(await cookieStore.get('oa_cross')) &&
        document.cookie.includes('oa_partitioned=ok') && !await document.hasStorageAccess()
      )()`)
    }
    for (const action of ['close', 'destroy']) {
      const other = action === 'close' ? first : await open('third')
      checks[action + 'Shared'] = other.page.session === session && new Set([...other.children, ...keeper.children].map(c => c.win)).size === 6
      const modal = keeper.nested.page
      await modal.executeJavaScript(`document.querySelector('dialog').showModal()
        document.querySelector('input').value = ${JSON.stringify(action)}`)
      await close(other, action)
      checks[action + 'Survivors'] = !keeper.win.isDestroyed() && !keeper.page.isDestroyed() && keeper.children.every(c =>
        !c.win.isDestroyed() && c.win.isVisible() && !c.page.isDestroyed() && c.win.webContents === c.page && c.page.session === session)
      if (!checks[action + 'Survivors']) break
      checks[action + 'Dialog'] = await modal.executeJavaScript(`(() => {
        const dialog = document.querySelector('dialog')
        if (!dialog.matches(':modal')) return false
        dialog.close(dialog.querySelector('input').value)
        return !dialog.open && dialog.returnValue === ${JSON.stringify(action)}
      })()`)
      checks[action + 'Message'] = await message(keeper, action)
      checks[action + 'Detached'] = await keeper.detached.page.executeJavaScript('window.opener === null && location.pathname === "/detached"')
    }
    if (checks.destroySurvivors) await memorySaver(keeper)
    if (!keeper.win.isDestroyed()) await close(keeper, 'close')
    checks.finalClose = all().every(wc => wc.session !== session && !wc.getURL().startsWith(origin + '/')) && !root.isDestroyed()
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    for (const win of created) if (!win.isDestroyed()) win.destroy()
    server.close()
  }
}
