// Run in a disposable OpenArc test instance with main-eval.mjs.
module.exports = async (req) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires an isolated test instance')
  const startup = require('./wait-for-startup.cjs')
  const shell = webContents.getAllWebContents().find((w) => w.getURL().includes('view=shell'))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const invoke = (...args) => action(shell, ...args)
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const state = () => invoke('state.get')
  const page = async (id) => webContents.fromId((await state()).tabs[id].webContentsId)
  const openFixture = async (owner, url) => {
    const id = await action(owner, 'tab.new', { url })
    const wc = await startup('compatibility tab', async () => webContents.fromId((await action(owner, 'state.get')).tabs[id]?.webContentsId ?? -1))
    await startup(url, () => wc.getURL() === url && !wc.isLoadingMainFrame())
    return wc
  }
  if (Object.keys((await state()).tabs).length) throw Error('Requires a new profile with no restored tabs')
  const hits = []
  const checks = {}
  const server = req('node:http').createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    const path = request.url
    hits.push({ path, body, method: request.method, ref: request.headers.referer, cookie: request.headers.cookie })
    if (path === '/redirect') return response.writeHead(307, { Location: '/result' }).end()
    if (path === '/sw.js') return response.writeHead(200, { 'Content-Type': 'application/javascript' }).end('self.addEventListener("install", () => self.skipWaiting())')
    response.setHeader('Content-Type', 'text/html')
    if (path !== '/') return response.end('<title>Child</title><script>window.opener?.postMessage("ready", location.origin)</script>child')
    response.setHeader('Set-Cookie', 'example=present; HttpOnly; SameSite=Lax')
    response.end(`<!doctype html><title>OpenArc compatibility tests</title>
      <style>body{font:16px system-ui;padding:35px}button,a{display:block;margin:16px;padding:8px;width:260px}</style>
      <form action="/redirect" method="post" target="_blank"><input type=hidden name="choice" value="a + b"><button id="post">Submit in new tab</button></form>
      <a id="link" target="_blank" href="/link">Link in new tab</a>
      <a id="private" target="_blank" rel="noreferrer" href="/private">Without referrer</a>
      <button id="login" onclick="window.child=window.open('/popup','login')">Sign-in window</button>
      <button id="blank" onclick="const w=window.open('');if(w)w.document.write('<title>Receipt</title>Receipt')">Blank receipt</button>
      <button id="twice" onclick="window.open('/first'); window.open('/duplicate')">Two requests in one click</button>
      <script>addEventListener('message',e=>{if(e.origin===location.origin) window.reply=e.data})</script>`)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tabId = await invoke('tab.new', { url })
    const parent = await page(tabId)
    const deadline = Date.now() + 10000
    while (parent.getURL() !== url || parent.isLoadingMainFrame() || parent.getTitle() !== 'OpenArc compatibility tests') {
      if (Date.now() >= deadline) throw Error('Timed out loading the local compatibility document')
      await wait(40)
    }
    const rootSize = () => parent.executeJavaScript('getComputedStyle(document.documentElement).fontSize')
    const initialSize = await rootSize()
    const original = (await state()).settings.fontSize
    await invoke('settings.update', { fontSize: 22 })
    await wait(200)
    checks.fontSize = (await rootSize()) === '22px'
    await Promise.all([21, 18, original].map((fontSize) => invoke('settings.update', { fontSize })))
    await wait(200)
    checks.fontReset = (await rootSize()) === initialSize
    checks.permissions = await parent.executeJavaScript('navigator.permissions.query({name:"geolocation"}).then(p=>p.state==="prompt")')
    checks.storage = await parent.executeJavaScript('localStorage.setItem("test","ok");localStorage.getItem("test")==="ok" && !document.cookie.includes("example=")')
    let workerTimer
    try {
      checks.worker = await Promise.race([
        parent.executeJavaScript('navigator.serviceWorker.register("/sw.js").then(()=>true,()=>false)'),
        new Promise((_, reject) => { workerTimer = setTimeout(() => reject(Error('Timed out registering the local service worker')), 10000) })
      ])
    } finally {
      clearTimeout(workerTimer)
    }
    await parent.executeJavaScript('fetch("/ping").then(r=>r.ok)')
    checks.cookies = hits.find((r) => r.path === '/ping')?.cookie === 'example=present'
    const click = async (target, modifiers = []) => {
      const pos = await parent.executeJavaScript('document.getElementById("' + target + '").getBoundingClientRect().toJSON()')
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) parent.sendInputEvent({ type, button: 'left', modifiers, clickCount: 1, x: Math.round(pos.x + 24), y: Math.round(pos.y + 12) })
      await wait(600)
    }
    for (const target of ['post', 'link', 'private', 'login', 'blank', 'twice']) {
      await click(target)
      const children = Object.keys((await state()).tabs).filter((id) => id !== tabId)
      const child = children.length === 1 && (await page(children[0]))
      if (target === 'post') {
        const received = hits.filter((r) => r.path === '/result')
        checks.post = received.length === 1 && received[0].method === 'POST' && received[0].body === 'choice=a+%2B+b'
      }
      if (target === 'link') {
        checks.referrer = hits.find((r) => r.path === '/link')?.ref === url
        checks.noopener = !!child && (await child.executeJavaScript('window.opener===null'))
        checks.preload = !!child && (await child.executeJavaScript('Notification.permission==="default" && !window.openarc && !window.require'))
      }
      if (target === 'private') checks.noreferrer = hits.some((r) => r.path === '/private' && !r.ref)
      if (target === 'login') {
        checks.opener = await parent.executeJavaScript('!!window.child && window.reply==="ready"')
        await parent.executeJavaScript('window.child?.close()')
        await wait(210)
        checks.close = !children.length ? false : !(await state()).tabs[children[0]]
      }
      if (target === 'twice') checks.singlePopup = !!child && hits.some((r) => r.path === '/first') && !hits.some((r) => r.path === '/duplicate')
      if (target === 'blank') checks.blank = !!child && (await child.executeJavaScript('document.title==="Receipt"'))
      for (const id of children) if ((await state()).tabs[id]) await invoke('tab.close', { tabId: id })
      await invoke('tab.activate', { tabId })
      await wait(180)
    }
    await click('link', ['meta'])
    const st = await state()
    const background = Object.keys(st.tabs).find((id) => id !== tabId)
    checks.background = !!background && Object.values(st.windows).some((w) => w.focusedTabId === tabId)
    if (background) await invoke('tab.close', { tabId: background })
    await invoke('site.setPermission', { tabId, permission: 'geolocation', setting: 'block' })
    checks.denied = await parent.executeJavaScript('navigator.permissions.query({name:"geolocation"}).then(p=>p.state==="denied")')
    await invoke('site.setPermission', { tabId, permission: 'geolocation', setting: 'ask' })
    checks.reset = await parent.executeJavaScript('navigator.permissions.query({name:"geolocation"}).then(p=>p.state==="prompt")')
    await invoke('tab.pin', { tabId })
    await parent.executeJavaScript('document.getElementById("link").href=location.href.replace("127.0.0.1","localhost")+"preview"')
    await click('link')
    const peek = Object.values((await state()).windows).find((w) => w.peekTabId)?.peekTabId
    checks.peek = !!peek && hits.some((r) => r.path === '/preview')
    if (peek) {
      const preview = await page(peek)
      const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
      await preview.executeJavaScript('navigator.geolocation.getCurrentPosition(()=>{}, e=>window.denied=e.code)')
      await wait(400)
      const blocked = await overlay.executeJavaScript(`(() => {
        const deny = Array.from(document.querySelectorAll('button')).find(b => b.innerText.trim() === 'Not Now')
        deny?.click()
        return !!deny
      })()`)
      await wait(600)
      checks.peekPrompt = blocked && !preview.isDestroyed() && await preview.executeJavaScript('window.denied === 1') &&
        await overlay.executeJavaScript(`!!document.querySelector('button[title="Close (Esc)"]')`)
      await invoke('peek.close')
    }
    await wait(350)
    await invoke('tab.unpin', { tabId })
    await invoke('tab.navigate', { tabId, input: 'localhost:' + server.address().port + '?q=1#test' })
    await wait(650)
    checks.local = parent.getURL() === 'http://localhost:' + server.address().port + '/?q=1#test'
    const settingsId = await invoke('tab.new', { url: 'openarc://browser-settings/privacy' })
    const settings = await startup('privacy settings', () => page(settingsId))
    await startup('privacy settings bridge', () => !settings.isLoading() && settings.executeJavaScript('!!window.openarc?.invoke'))
    for (const host of ['shop.abc.test', 'api.abc.test', 'one.github.io', 'two.github.io', '10.0.0.5', '11.0.0.5']) {
      await parent.session.cookies.set({ url: 'https://' + host, name: 'local', value: 'test' })
    }
    const sites = await action(settings, 'browser.sites')
    checks.shortDomains = sites.some((s) => s.domain === 'abc.test' && s.cookies === 2)
    checks.privateSuffixes = ['one.github.io', 'two.github.io'].every((h) => sites.some((s) => s.domain === h && s.cookies === 1))
    checks.ip = ['10.0.0.5', '11.0.0.5'].every((h) => sites.some((s) => s.domain === h && s.cookies === 1))
    await action(settings, 'browser.deleteSite', { domain: 'one.github.io' })
    const remaining = await action(settings, 'browser.sites')
    checks.scopedRemoval = !remaining.some((s) => s.domain === 'one.github.io') && remaining.some((s) => s.domain === 'two.github.io')
    const { shell: privateShell } = await require('./open-test-window.cjs')(req, 'incognito', () => invoke('app.newWindow', { incognito: true }))
    const privatePage = await openFixture(privateShell, url + 'private-test')
    checks.isolation = !privatePage.session.isPersistent() && privatePage.session !== privateShell.session && hits.some((r) => r.path === '/private-test' && !r.cookie) && (await privatePage.executeJavaScript('!localStorage.getItem("test")'))
    await privatePage.executeJavaScript('localStorage.setItem("test","private")')
    const probe = await openFixture(shell, url + 'storage-test')
    checks.storageBeforeDelete = await probe.executeJavaScript('localStorage.getItem("test")==="ok"')
    await action(settings, 'browser.deleteSite', { domain: '127.0.0.1' })
    await probe.loadURL(url + 'storage-recheck')
    checks.portRemoval = await probe.executeJavaScript('localStorage.getItem("test")===null') && hits.some(r => r.path === '/storage-recheck' && !r.cookie)
    checks.scopedStorage = (await privatePage.executeJavaScript('localStorage.getItem("test")==="private"')) && (await action(settings, 'browser.sites')).some((s) => s.domain === 'two.github.io')
    return { checks, failed: Object.keys(checks).filter((k) => !checks[k]) }
  } finally {
    server.close()
  }
}
