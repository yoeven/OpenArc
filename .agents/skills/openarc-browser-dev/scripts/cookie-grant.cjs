// Real loopback requests. Share the private cookie controller’s debugger for input.
module.exports = async (req, _dir, priv) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Isolated Electron only')
  const view = name => priv?.[name] ?? webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const invoke = (...args) => view('shell').executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ui = script => view('overlay').executeJavaScript(script)
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1 || (!priv && Object.keys(initial.windows).length !== 1) || initial.settings.thirdPartyCookies === 'block') throw Error('Requires a clean regular profile')
  const mode = thirdPartyCookies => (priv?.root ?? view('shell')).executeJavaScript('window.openarc.invoke("settings.update", ' + JSON.stringify({ thirdPartyCookies }) + ')')
  const until = async (label, read) => {
    for (let i = 0; i < 100; i++) {
      const value = await read()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }

  const checks = {}
  const samples = {}
  const markers = ['seed', 'before', 'approved', 'sibling', 'reloaded', 'saved', 'revoked', 'stale', 'pending']
  const cookie = name => 'oa_grant_' + name + '=yes'
  let documentId = 0
  const server = req('node:http').createServer((request, response) => {
    const [, route, phase] = request.url.split('/')
    response.setHeader('Cache-Control', 'no-store')
    const write = route === 'seed' ? 'seed' : route === 'echo' ? phase : null
    if (markers.includes(write)) response.setHeader('Set-Cookie', cookie(write) + '; SameSite=None; Secure; Path=/')
    if (route === 'echo') {
      response.setHeader('Content-Type', 'application/json')
      const sent = (request.headers.cookie ?? '').split(/;\s*/)
      return response.end(JSON.stringify(markers.filter(name => sent.includes(cookie(name)))))
    }
    response.setHeader('Content-Type', 'text/html')
    const content = route === 'parent'
      ? '<iframe id="active" src="' + child + '/active"></iframe>'
      : `<button>Continue</button><script>
          window.documentId = ${++documentId}
          function ask() {
            window.verdict = null
            document.requestStorageAccess().then(() => window.verdict = 'ok', e => window.verdict = e.name)
          }
          document.querySelector('button').onclick = event => {
            window.pressed = event.isTrusted && navigator.userActivation.isActive
            if (window !== top) ask()
          }
        </script>`
    response.end('<!doctype html><title>Cookie grant</title><link rel="icon" href="data:,"><style>body{margin:0}iframe{display:block;border:0}button{width:180px;height:52px}</style>' + content)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const child = 'http://localhost:' + server.address().port
  const parent = 'http://127.0.0.1:' + server.address().port
  const saved = async () => (await invoke('browser.permissions')).find(p => p.origin === child && p.permission === 'storage-access:' + parent)?.setting
  let page, own
  try {
    if (!priv) await mode('filter')
    const tabId = await invoke('tab.new', { url: child + '/seed' })
    page = await require('./wait-for-startup.cjs')('seed cookie', async () => {
      const wc = webContents.fromId((await state()).tabs[tabId]?.webContentsId ?? -1)
      return wc && wc.getURL() === child + '/seed' && !wc.isLoading() && wc
    })
    if (page.session.isPersistent() === !!priv) throw Error('Wrong website session')
    await ui('window.openarc.on("overlay", state => { window.grantPrompt = state?.permission ?? null }); true')
    own = !page.debugger.isAttached()
    if (own) page.debugger.attach('1.3')
    const click = frame => until('trusted click on ' + frame.url, async () => {
      if (await frame.executeJavaScript('window.pressed')) return true
      for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
        await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 32, y: 24, button: 'left', clickCount: 1 })
      }
    })
    const frameAt = (path, previous) => until('frame ' + path, async () => {
      const frame = page.mainFrame.frames.find(f => f.url === child + '/' + path)
      if (!frame || page.isLoading()) return
      const id = await frame.executeJavaScript('window.documentId').catch(() => null)
      return id && id !== previous && frame
    })
    const echo = async (frame, phase) => {
      const result = await frame.executeJavaScript(`fetch('/echo/${phase}', { credentials: 'include', cache: 'no-store' }).then(r => r.json())`)
      if (priv) {
        const allowed = ['initial', 'approved', 'readback', 'saved', 'final'].includes(phase)
        const values = await frame.executeJavaScript(`Promise.all([document.hasStorageAccess(), document.cookie.includes('oa_grant_seed=yes'), cookieStore.get('oa_grant_seed').then(Boolean)])`)
        samples[phase + 'Script'] = values
        checks[phase + 'Script'] = values.every(v => v === allowed)
      }
      samples[phase] = result
      return result
    }
    const request = async frame => {
      await click(frame)
      const card = await until('paired storage card', () => ui('window.grantPrompt'))
      if (card.permission !== 'storage-access' || card.origin !== child || card.storageParent !== parent) throw Error('Incorrect permission scope')
    }
    const verdict = frame => until('storage access decision', () => frame.executeJavaScript('window.verdict'))
    const dismissed = () => until('permission dismissal', () => ui('!window.grantPrompt'))

    checks.firstParty = (await echo(page.mainFrame, 'initial')).includes('seed')
    await click(page.mainFrame)
    await page.loadURL(parent + '/parent')
    let active = await frameAt('active')
    checks.filtered = !(await echo(active, 'before')).length
    await request(active)
    const allow = `[...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].find(b => b.textContent.trim() === 'Allow')`
    await until('approval enabled', () => ui('!!' + allow))
    await ui(allow + '.click()')
    await dismissed()
    checks.approved = await verdict(active) === 'ok' && await saved() === 'allow'
    checks.grantedRequest = (await echo(active, 'approved')).includes('seed')
    checks.grantedResponse = (await echo(active, 'readback')).includes('approved')

    // Permission requests identify only a URL, so add a same-origin sibling after the decision.
    await page.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', '<iframe id="sibling" src="${child}/sibling"></iframe>')`)
    checks.siblingFiltered = !(await echo(await frameAt('sibling'), 'sibling')).length
    await page.executeJavaScript('document.querySelector("#sibling").remove()')
    const previous = await active.executeJavaScript('window.documentId')
    if (!active.reload()) throw Error('Unable to reload the granted frame')
    active = await frameAt('active', previous)
    checks.reloadedFiltered = !(await echo(active, 'reloaded')).length
    await active.executeJavaScript('ask()')
    checks.silentRegrant = await verdict(active) === 'ok' && !await ui('window.grantPrompt')
    checks.regranted = (await echo(active, 'saved')).includes('seed')
    await invoke('browser.resetPermissions', { origin: parent })
    checks.liveReset = !await saved() && !(await echo(active, 'revoked')).length
    await invoke('browser.setPermission', { origin: child, permission: 'storage-access:' + parent, setting: 'allow' })
    checks.resetStaysRevoked = await saved() === 'allow' && !(await echo(active, 'stale')).length
    await invoke('browser.resetPermissions', { origin: parent })

    await page.loadURL(parent + '/parent')
    active = await frameAt('active')
    await request(active)
    await mode('block')
    await dismissed()
    checks.pendingCancelled = await verdict(active) === 'NotAllowedError' && !await saved()
    checks.pendingFiltered = !(await echo(active, 'pending')).length
    await page.loadURL(child + '/verify')
    checks.onlyApprovedWrites = (await echo(page.mainFrame, 'final')).join() === 'seed,approved,saved'
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (own && page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    server.close()
    server.closeAllConnections()
    await mode(initial.settings.thirdPartyCookies)
  }
}
