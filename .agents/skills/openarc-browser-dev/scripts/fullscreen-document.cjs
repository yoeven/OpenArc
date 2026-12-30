// Real API requests in a page and two cross-origin frames. Only the guarded visible runner may move Spaces.
function frame() {
  const report = data => parent.postMessage({ ...data, enabled: document.fullscreenEnabled }, '*')
  document.onfullscreenchange = () => report({ expanded: !!document.fullscreenElement })
  document.onclick = event => {
    const trusted = event.isTrusted && navigator.userActivation.isActive
    document.documentElement.requestFullscreen().then(() => report({ trusted }), error => report({ trusted, error: error.name }))
  }
  report({ ready: true })
}

function page(origin) {
  window.framesSeen = {}
  window.changes = []
  window.onmessage = event => {
    if (event.origin !== origin) return
    const frame = Array.from(document.querySelectorAll('iframe')).find(el => el.contentWindow === event.source)
    if (frame) framesSeen[frame.id] = { ...framesSeen[frame.id], ...event.data }
  }
  document.onfullscreenchange = () => changes.push(document.fullscreenElement?.id ?? null)
  document.querySelector('button').onclick = async event => {
    const target = document.createElement('section')
    target.id = 'stage'
    target.textContent = 'OpenArc fullscreen'
    document.body.append(target)
    const result = window.request = { trusted: event.isTrusted && navigator.userActivation.isActive }
    try {
      const options = { navigationUI: 'hide' }
      if (window.screenDetails) {
        result.screenReads = 0
        Object.defineProperty(options, 'screen', { get() {
          result.screenReads++
          return window.screenDetails.currentScreen
        } })
      }
      await target.requestFullscreen(options)
      result.entered = true
      if (window.cancelEarly) {
        await document.exitFullscreen()
        result.exited = true
      }
    } catch (error) {
      result.error = error.name
    }
  }
}

module.exports = async (req, dir, mode = 'background') => {
  const { act, calls, cleanup, finish, html, native, realFocus, until, view, visible, webContents, win } = await require('./fullscreen-window.cjs')(req, mode)
  const same = req('node:util').isDeepStrictEqual
  const servers = []
  const serve = async body => {
    const server = req('node:http').createServer((request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      response.end('<!doctype html>' + body)
    })
    servers.push(server)
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    return 'http://127.0.0.1:' + server.address().port
  }
  const checks = {}
  try {
    const childOrigin = await serve(`<style>html,body{height:100%;margin:0;background:#23314d;color:white}</style>
      <body><script>(${frame})()</script>Embedded content</body>`)
    const origin = await serve(`<title>Fullscreen documents</title>
      <style>body{padding:16px}button,iframe{display:block;border:0;margin:10px;width:160px;height:48px}section:fullscreen{background:#104556;color:white;display:grid;place-content:center;font:32px system-ui}</style>
      <button>Fullscreen</button>
      <script>(${page})('${childOrigin}')</script>
      <iframe id="blocked" allow="fullscreen 'none'; window-management 'none'" src="${childOrigin}/blocked"></iframe>
      <iframe id="allowed" allow="fullscreen" src="${childOrigin}/allowed"></iframe>`)
    await act('settings.update', { autoPip: false, developerModeOnLocalhost: false })
    if ((await act('state.get')).windows[win.id].sidebarCollapsed) await act('sidebar.toggle')
    const url = origin + '/'
    const id = await act('tab.new', { url })
    const wc = await require('./wait-for-startup.cjs')('fullscreen page', () => webContents.getAllWebContents().find(w => w.getURL() === url && view(w) && !w.isLoading()))
    wc.on('enter-html-full-screen', () => html.push('enter'))
    wc.on('leave-html-full-screen', () => html.push('leave'))
    const read = expression => wc.executeJavaScript(expression)
    const bounds = () => view(wc)?.getBounds()
    const full = () => {
      const { width, height } = win.getContentBounds()
      return same(bounds(), { x: 0, y: 0, width, height })
    }
    await until(() => read('framesSeen.allowed?.ready && framesSeen.blocked?.ready'), 'both frame policies')
    const before = bounds()
    const windowBefore = win.getContentBounds()
    const inline = () => !native() && same(before, bounds())
    const click = async selector => {
      if (visible && !realFocus()) throw Error('Visible fullscreen document lost focus')
      const point = await read(`(() => {
        window.request = null
        const r = document.querySelector('${selector}').getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)
      for (const type of ['mouseDown', 'mouseUp']) wc.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
    }
    const enter = async () => {
      await click('button')
      await until(async () => {
        const request = await read('window.request')
        if (request?.error) throw Error('Fullscreen failed ' + request.error)
        return request?.trusted && request.entered && native() && full() && await read('document.fullscreenElement?.id === "stage" && changes.at(-1) === "stage"')
      }, 'trusted document fullscreen').catch(async error => {
        const detail = await read('({ request, changes, id: document.fullscreenElement?.id, focus: document.hasFocus() })')
        throw Error(error.message + ' ' + JSON.stringify({ detail, native: native(), page: bounds(), window: win.getContentBounds() }))
      })
    }
    // Only the topmost view counts. The page covers the whole window.
    const notice = () => {
      const top = win.contentView.children.findLast(v => v.getVisible())
      return top?.webContents.getURL().includes('hud=toast') ? top.webContents.executeJavaScript('document.body.innerText.trim()') : null
    }
    const text = '127.0.0.1 is now full screen. Press Esc to exit.'
    checks.inlineDocument = !full() && await read('document.fullscreenEnabled && !document.fullscreenElement')
    const denied = await read('document.body.requestFullscreen().then(() => null, e => e.name)')
    checks.documentRequiresGesture = denied === 'TypeError' && !html.length && !calls.length
    await click('#blocked')
    await until(() => read('framesSeen.blocked.error'), 'policy denial')
    checks.framePolicyDenied = !html.length && !calls.length && await read('framesSeen.blocked.trusted && !framesSeen.blocked.enabled && framesSeen.blocked.error === "TypeError"')
    await click('#allowed')
    await until(() => native() && full() && read('framesSeen.allowed.expanded && framesSeen.allowed.trusted && changes.at(-1) === "allowed"'), 'delegated fullscreen')
    checks.delegatedFrame = same(html, ['enter']) && await read('framesSeen.allowed.enabled && document.fullscreenElement?.id === "allowed"')
    checks.notice = await until(async () => await notice() === text)
    if (dir) req('node:fs').writeFileSync(dir + '/fullscreen-notice.png', await require('./capture-view.cjs')(win.contentView.children.at(-1).webContents))
    await read('document.exitFullscreen()')
    await until(() => inline() && read('framesSeen.allowed.expanded === false && changes.at(-1) === null'), 'delegated exit')
    checks.frameExit = same(calls, [true, false]) && same(html, ['enter', 'leave'])
    checks.noticeLeaves = !await notice()

    // The window was already fullscreen before the page asked. The page can give up only its own layer.
    await act('command.run', { id: 'window.fullscreen' })
    await until(native, 'browser fullscreen')
    await new Promise(resolve => setTimeout(resolve, 300))
    checks.noticeForPagesOnly = !await notice()
    await enter()
    checks.noticeAgain = await until(async () => await notice() === text)
    checks.fillsViewport = await read('document.fullscreenElement.matches(":fullscreen") && document.fullscreenElement.clientWidth === innerWidth && document.fullscreenElement.clientHeight === innerHeight')
    if (dir) req('node:fs').writeFileSync(dir + '/document-fullscreen.png', await require('./capture-view.cjs')(wc))
    await read('history.pushState({}, "", "#step")')
    await until(async () => (await act('state.get')).tabs[id]?.url === url + '#step', 'in-page navigation')
    checks.noticeFades = await until(async () => !await notice()) || await until(async () => !await notice())
    checks.sameDocument = native() && full() && await read('document.fullscreenElement?.id === "stage"')
    await read('document.exitFullscreen()')
    await until(() => !full() && read('changes.at(-1) === null'), 'return to browser fullscreen')
    checks.independentNativeOwner = native() && calls.length === 3 && html.length === 4
    await act('command.run', { id: 'window.fullscreen' })
    await until(inline, 'return to initial bounds')

    await enter()
    await read('document.fullscreenElement.remove()')
    await until(() => inline() && read('!document.fullscreenElement && changes.at(-1) === null'), 'removed fullscreen element')
    checks.removalExits = calls.length === 6 && html.length === 6

    await enter()
    await act('overlay.open', {
      tabId: id, kind: 'permission', anchor: { x: 236, y: 48, width: 1, height: 1 },
      permission: { requestId: 'fullscreen-document', origin, permission: 'camera' }
    })
    const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
    await until(() => view(overlay) && inline() && read('!document.fullscreenElement && changes.at(-1) === null'), 'test permission overlay')
    checks.promptRestoresBounds = calls.length === 8 && html.length === 8
    await act('overlay.close')
    await until(() => !view(overlay), 'test permission overlay dismissal')

    await read('window.cancelEarly = true')
    await click('button')
    await until(() => inline() && calls.length === 10 && read('request?.exited && changes.at(-1) === null'), 'immediate cancellation')
    checks.earlyExit = same(html, Array(5).fill(['enter', 'leave']).flat()) && await read('request.trusted && request.entered && !document.fullscreenElement')
    await read('window.cancelEarly = false')
    await enter()
    await wc.loadURL(origin + '/next')
    await until(() => inline() && read('!document.fullscreenElement'), 'replacement document')
    checks.navigationRestores = calls.length === 12 && wc.getURL() === origin + '/next'

    const permission = 'window-management'
    const setAccess = (origin, setting) => act('browser.setPermission', { origin, permission, setting })
    const deniedDetails = 'window.getScreenDetails().then(() => null, error => error.name)'
    const display = () => req('electron').screen.getDisplayMatching(win.getBounds()).id
    const originalDisplay = display()
    await setAccess(origin, 'block')
    checks.screenDetailsDenied = await read(deniedDetails) === 'NotAllowedError' && inline() && calls.length === 12
    await setAccess(origin, 'allow')
    await setAccess(childOrigin, 'allow')
    const blockedFrame = wc.mainFrame.frames.find(frame => frame.url === childOrigin + '/blocked')
    checks.screenPolicyDenied = await blockedFrame.executeJavaScript(deniedDetails) === 'NotAllowedError'
    await setAccess(childOrigin, 'ask')
    checks.screenDetailsGranted = await read(`window.getScreenDetails().then(details => {
      window.screenDetails = details
      return details.screens.includes(details.currentScreen)
    })`)
    // A separate trusted click supplies activation. An ignored screen option would otherwise pass on one display.
    await enter()
    checks.currentScreenFullscreen = display() === originalDisplay && await read('request.screenReads === 1')
    await read('document.exitFullscreen()')
    await until(() => inline() && read('!document.fullscreenElement && changes.at(-1) === null'), 'current screen exit')
    checks.currentScreenRestores = calls.length === 14 && display() === originalDisplay && same(windowBefore, win.getContentBounds())
    await read('delete window.screenDetails')
    await setAccess(origin, 'block')
    checks.screenDetailsRevoked = await read(deniedDetails) === 'NotAllowedError'
    await setAccess(origin, 'ask')

    await enter()
    await act('tab.close', { tabId: id })
    await until(async () => !native() && !view(wc) && !(await act('state.get')).tabs[id], 'closing owner')
    checks.closingRestores = calls.length === 16 && same(windowBefore, win.getContentBounds())
    return finish(checks, 16)
  } finally {
    for (const server of servers) server.close()
    cleanup()
  }
}
