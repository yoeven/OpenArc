// Exercise a real website service worker. Only the macOS notification and its clicks are simulated.
const { createServer } = require('node:http')
const { join } = require('node:path')
const startup = require('./wait-for-startup.cjs')
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(label, read) {
  const deadline = Date.now() + 6000
  do {
    const value = await read()
    if (value) return value
    await wait(25)
  } while (Date.now() < deadline)
  throw Error('Timed out waiting for ' + label)
}

function installWorker() {
  self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
  self.addEventListener('message', event => {
    if (event.data === 'identity' || event.data === 'openarc-opened-client:00000000-0000-4000-8000-000000000000') event.ports[0].postMessage(event.source.id)
    else event.waitUntil(fetch('/unexpected-worker-message'))
  }, true)
  self.addEventListener('notificationclick', event => {
    const { name, url, target } = event.notification.data
    const receipt = { name, action: event.action, title: event.notification.title }
    const attempt = async fn => {
      try {
        const result = await fn()
        return result === null ? { missing: true } : {
          client: result instanceof WindowClient, type: result.type, id: result.id, url: result.url
        }
      } catch (error) {
        return { failure: error.name }
      }
    }
    let returned = false
    event.waitUntil((async () => {
      // Use the click after returning from the listener, inside the lifetime of waitUntil.
      await new Promise(resolve => setTimeout(resolve, 35))
      receipt.returned = returned
      if (name === 'held') await fetch('/hold-click')
      const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      receipt.before = windows.map(client => client.id)
      if (name === 'open') {
        receipt.missing = await attempt(() => self.clients.openWindow())
        receipt.disallowed = await attempt(() => self.clients.openWindow('about:blank'))
        receipt.invalid = await attempt(() => WindowClient.prototype.focus.call({}))
      }
      if (name === 'fast') {
        receipt.invalid = await attempt(() => self.clients.openWindow.call({}, '/invalid'))
        receipt.malformed = await attempt(() => self.clients.openWindow('http://['))
      }
      receipt.result = await attempt(() => target ? windows.find(client => client.id === target).focus() : self.clients.openWindow(url))
      if (name === 'open' || name === 'held') receipt.repeat = await attempt(() => self.clients.openWindow('/repeat'))
      await fetch('/receipt', { method: 'POST', body: JSON.stringify(receipt) })
      if (name === 'fast') await fetch('/hold-fast')
    })())
    returned = true
  })
}

async function clientIdentity(message = 'identity') {
  const registration = await navigator.serviceWorker.ready
  const channel = new MessageChannel()
  let timer
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('No client identity')), 4000)
      channel.port1.onmessage = event => resolve(event.data)
      registration.active.postMessage(message, [channel.port2])
    })
  } finally {
    clearTimeout(timer)
    channel.port1.close()
  }
}

module.exports = async (req, dir) => {
  const { app, Notification, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
      !dir || app.commandLine.getSwitchValue('user-data-dir') !== join(dir, 'profile') || process.env.OA_TEST_WINDOW !== 'desktop' ||
      globalThis.__systemAccess?.notifications !== 'granted' || !Array.isArray(globalThis.__notifications) || globalThis.__notifications.length) {
    throw Error('Requires the guarded background launcher and simulated notifications')
  }
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1 || Object.keys(initial.windows).length !== 1) throw Error('Requires a fresh profile')
  const primary = initial.profiles[0].id
  const checks = {}
  const receipts = []
  const requests = []
  const posted = []
  const closed = new Set()
  const { show, close } = Notification.prototype
  let redirect
  let releaseClick
  let releaseFast
  const foreign = createServer((request, response) => {
    if (request.url === '/landing' || request.url === '/foreign') {
      requests.push(request.url === '/landing' ? 'foreign-landing' : 'foreign-direct')
      return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Other origin</title>')
    }
    requests.push(request.url === '/favicon.ico' ? 'foreign-icon' : 'other-origin')
    response.writeHead(204).end()
  })
  const site = createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript' })
      return response.end('(' + installWorker.toString() + ')()')
    }
    if (request.url === '/receipt' && request.method === 'POST') {
      let body = ''
      request.setEncoding('utf8')
      request.on('data', chunk => { if (body.length < 16384) body += chunk })
      request.on('end', () => {
        try {
          receipts.push(JSON.parse(body))
          response.writeHead(204).end()
        } catch {
          response.writeHead(400).end()
        }
      })
      return
    }
    requests.push(request.url)
    if (request.url === '/hold-click') {
      releaseClick = () => response.writeHead(204).end()
      return
    }
    if (request.url === '/hold-fast') {
      releaseFast = () => response.writeHead(204).end()
      return
    }
    if (request.url === '/redirect') {
      redirect = () => response.writeHead(302, { Location: '/same' }).end()
      return
    }
    if (request.url === '/leave') return response.writeHead(302, { Location: 'http://127.0.0.1:' + foreign.address().port + '/landing' }).end()
    const send = () => response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><title>Local notification target</title>
      <script>
        navigator.serviceWorker.addEventListener('message', () => fetch('/unexpected-page-message'), true)
        const send = ServiceWorker.prototype.postMessage
        ServiceWorker.prototype.postMessage = function (...args) {
          if (args[0] !== 'identity' && args[0] !== 'openarc-opened-client:00000000-0000-4000-8000-000000000000') fetch('/unexpected-page-send')
          return send.apply(this, args)
        }
      </script>`)
    // A newly created tab can exist before its document has a WindowClient.
    if (request.url === '/opened') setTimeout(send, 175)
    else send()
  })
  const listen = server => new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const denied = result => result.missing || ['InvalidAccessError', 'NotAllowedError'].includes(result.failure)
  try {
    Notification.prototype.show = function () {
      posted.push(this)
      setImmediate(() => this.emit('show', {}))
    }
    Notification.prototype.close = function () { closed.add(this) }
    await Promise.all([listen(site), listen(foreign)])
    const origin = 'http://127.0.0.1:' + site.address().port
    const url = path => origin + path
    const identity = wc => wc.executeJavaScript('(' + clientIdentity.toString() + ')()')
    const active = (snapshot, id) => Object.values(snapshot.windows).some(win =>
      win.profileId === snapshot.tabs[id]?.profileId && win.activeTabBySpace[win.activeSpaceId] === id)
    const loaded = async (id, path) => {
      const tab = (await state()).tabs[id]
      const wc = tab?.webContentsId && webContents.fromId(tab.webContentsId)
      if (!wc || wc.isDestroyed() || wc.isLoading() || wc.getURL() !== url(path) || wc.getTitle() !== 'Local notification target') return
      return { id, wc, profile: tab.profileId }
    }
    const open = async path => {
      const id = await invoke('tab.new', { url: url(path) })
      return startup(path, () => loaded(id, path))
    }
    const register = async page => {
      await page.wc.executeJavaScript('navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(() => true)')
      await invoke('site.setPermission', { tabId: page.id, permission: 'notifications', setting: 'allow' })
      await until('origin grant', async () => await page.wc.executeJavaScript('Notification.permission') === 'granted')
    }
    const post = async (page, name, data = {}) => {
      const count = posted.length
      const args = [name, { silent: true, tag: 'fixture', actions: [{ action: 'view', title: 'View' }], data: { name, ...data } }]
      await page.wc.executeJavaScript('navigator.serviceWorker.ready.then(r => r.showNotification(...' + JSON.stringify(args) + '))')
      return until('display ' + name, () => posted[count])
    }
    const click = async (item, name, action = '') => {
      if (action) item.emit('action', { actionIndex: 0 }, 0)
      else item.emit('click', {})
      // Ignore subsequent events for an interaction which has already been consumed.
      item.emit('click', {})
      const receipt = await until('notificationclick ' + name, () => receipts.find(row => row.name === name))
      checks[name + '.waitUntil'] = receipt.returned && receipt.title === name && receipt.action === action
      return receipt
    }
    const verifyClient = async (name, receipt, target, session) => {
      const { result } = receipt
      const id = await identity(target.wc)
      checks[name + '.windowClient'] = result.client === true && result.type === 'window' && result.url === target.wc.getURL()
      checks[name + '.clientIdentity'] = !!id && result.id === id
      checks[name + '.session'] = target.wc.session === session
      checks[name + '.selected'] = active(await state(), target.id)
    }
    const first = await open('/source')
    await register(first)
    const session = first.wc.session
    const opened = await click(await post(first, 'open', { url: '/opened' }), 'open')
    const destination = await until('delayed target navigation', async () => {
      const tab = Object.values((await state()).tabs).find(t => t.url === url('/opened'))
      return tab && loaded(tab.id, '/opened')
    })
    await verifyClient('open', opened, destination, session)
    checks['open.newIdentity'] = !!opened.result.id && !opened.before.includes(opened.result.id)
    checks['open.validation'] = opened.missing.failure === 'TypeError' && opened.invalid.failure === 'TypeError' && opened.disallowed.failure === 'TypeError'
    checks['open.oneActivation'] = denied(opened.repeat) && Object.keys((await state()).tabs).length === 2

    const direct = 'http://127.0.0.1:' + foreign.address().port + '/foreign'
    const different = await click(await post(first, 'foreign', { url: direct }), 'foreign')
    const external = await until('cross-origin click', async () => Object.values((await state()).tabs).find(tab => tab.url === direct))
    checks['foreign.noClient'] = different.result.missing === true && active(await state(), external.id) && requests.includes('foreign-direct')
    checks['foreign.oneTab'] = Object.keys((await state()).tabs).length === 3

    const original = await open('/same')
    const duplicate = await open('/same')
    const target = await identity(duplicate.wc)
    checks['focus.distinctClients'] = !!target && await identity(original.wc) !== target
    await invoke('tab.activate', { tabId: first.id })
    const focus = await click(await post(first, 'focus', { target }), 'focus', 'view')
    checks['focus.matchAll'] = focus.before.includes(target)
    await verifyClient('focus', focus, duplicate, session)
    checks['focus.noExtraTab'] = Object.keys((await state()).tabs).length === 5

    await invoke('settings.update', { linkRouting: { routes: [{ mode: 'all', conditions: [{ match: 'equals', value: url('/draft') }], destination: 'little' }] } })
    await invoke('peek.open', { url: url('/draft') })
    const peek = Object.values((await state()).windows).find(w => w.peekTabId)
    const draft = await until('live draft', () => loaded(peek.peekTabId, '/draft'))
    await draft.wc.executeJavaScript('window.unsaved = "draft"')
    const returning = await click(await post(first, 'fromPeek', { target: await identity(original.wc) }), 'fromPeek')
    await verifyClient('fromPeek', returning, original, session)
    const kept = await state()
    checks['fromPeek.liveDraft'] = !kept.windows[peek.id].peekTabId && kept.tabs[draft.id]?.windowScope === null &&
      !draft.wc.isDestroyed() && kept.tabs[draft.id].webContentsId === draft.wc.id && await draft.wc.executeJavaScript('window.unsaved === "draft"')
    await invoke('settings.update', { linkRouting: { routes: [] } })
    await invoke('tab.close', { tabId: draft.id })

    const pending = click(await post(first, 'redirect', { url: '/redirect' }), 'redirect')
    await until('redirect request', () => redirect)
    const opening = Object.values((await state()).tabs).find(t => t.url === url('/redirect'))
    const siblingId = await invoke('tab.new', { url: url('/same'), background: true })
    const sibling = await until('concurrent identical URL', () => loaded(siblingId, '/same'))
    const siblingClient = await identity(sibling.wc)
    redirect()
    const redirected = await pending
    const final = await until('redirected tab', () => loaded(opening.id, '/same'))
    await verifyClient('redirect', redirected, final, session)
    checks['redirect.distinctClient'] = !!redirected.result.id && redirected.result.id !== siblingClient && !redirected.before.includes(redirected.result.id)

    const leaving = await click(await post(first, 'leave', { url: '/leave' }), 'leave')
    const landing = 'http://127.0.0.1:' + foreign.address().port + '/landing'
    const foreignTab = await until('cross-origin final navigation', async () => Object.values((await state()).tabs).find(tab => tab.url === landing))
    checks['leave.noClient'] = leaving.result.missing === true && active(await state(), foreignTab.id) && requests.includes('foreign-landing')

    // Keep both waitUntil handlers alive until their two activations are used.
    const count = Object.keys((await state()).tabs).length
    const held = click(await post(first, 'held', { target }), 'held')
    await until('first click waiting', () => releaseClick)
    const fast = await click(await post(first, 'fast', { url: '/fast' }), 'fast')
    const rapid = await until('second click navigation', async () => {
      const tab = Object.values((await state()).tabs).find(t => t.url === url('/fast'))
      return tab && loaded(tab.id, '/fast')
    })
    await verifyClient('fast', fast, rapid, session)
    checks['fast.invalidCallers'] = fast.invalid.failure === 'TypeError' && fast.malformed.failure === 'TypeError'
    await until('second click waiting', () => releaseFast)
    releaseClick()
    const resumed = await held
    releaseFast()
    await verifyClient('held', resumed, duplicate, session)
    checks['overlap.oneActivationEach'] = denied(resumed.repeat) && Object.keys((await state()).tabs).length === count + 1

    const ordinary = 'openarc-opened-client:00000000-0000-4000-8000-000000000000'
    const echoed = await duplicate.wc.executeJavaScript('(' + clientIdentity.toString() + ')(' + JSON.stringify(ordinary) + ')').catch(() => null)
    checks['messages.ordinary'] = echoed === target

    const retained = await post(first, 'background', { url: '/background' })
    await invoke('tab.close', { tabId: first.id })
    await until('source closed', () => first.wc.isDestroyed())
    const secondary = await invoke('profile.new', { name: 'Secondary' })
    await invoke('space.new', { profileId: secondary, name: 'Other' })
    const other = await open('/same')
    checks['profiles.independent'] = other.profile === secondary && other.wc.session !== session && await other.wc.executeJavaScript('Notification.permission') === 'default'
    await register(other)
    const otherId = await identity(other.wc)
    const marker = await post(other, 'secondary', { url: '/wrong-profile' })
    checks['profiles.distinctTags'] = !closed.has(retained) && !closed.has(marker) &&
      await other.wc.executeJavaScript('navigator.serviceWorker.ready.then(r => r.getNotifications()).then(rows => rows.map(n => n.title).join())') === 'secondary'
    const background = await click(retained, 'background')
    const owner = await until('profile-owned background tab', async () => {
      const tab = Object.values((await state()).tabs).find(t => t.url === url('/background'))
      return tab && loaded(tab.id, '/background')
    })
    checks['background.profile'] = owner.profile === primary && !background.before.includes(otherId)
    await verifyClient('background', background, owner, session)
    const changed = await state()
    checks['background.preservedOther'] = changed.tabs[other.id]?.profileId === secondary && other.wc.session !== owner.wc.session && !closed.has(marker)
    const stale = await post(other, 'replacement', { url: '/stale' })
    checks['replacement.retired'] = closed.has(marker)
    marker.emit('click', {})
    const snapshot = await state()
    checks['replacement.unregister'] = await other.wc.executeJavaScript('navigator.serviceWorker.ready.then(r => r.unregister())')
    checks['replacement.closed'] = closed.has(stale)
    stale.emit('click', {})
    await wait(250)
    checks.noDuplicateDispatch = ['open', 'foreign', 'focus', 'fromPeek', 'redirect', 'leave', 'held', 'fast', 'background'].every(name => receipts.filter(item => item.name === name).length === 1) && receipts.length === 9
    checks.privateHandshake = !requests.some(path => path.startsWith('/unexpected-'))
    checks.noLateActivation = Object.keys((await state()).tabs).length === Object.keys(snapshot.tabs).length &&
      !requests.some(path => ['other-origin', '/repeat', '/invalid', '/stale', '/wrong-profile'].includes(path))
    checks.simulatedOnly = globalThis.__notifications.length === 0
  } catch (error) {
    checks.completed = false
    return { checks, failed: Object.keys(checks).filter(key => checks[key] !== true), detail: error.message, receipts, requests }
  } finally {
    Notification.prototype.show = show
    Notification.prototype.close = close
    for (const server of [site, foreign]) {
      server.close()
      server.closeAllConnections()
    }
  }
  return { checks, failed: Object.keys(checks).filter(key => checks[key] !== true), receipts, requests, notificationCenter: 'simulated' }
}
