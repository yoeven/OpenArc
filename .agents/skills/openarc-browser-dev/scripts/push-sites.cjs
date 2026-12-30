// The ordinary public worker tests use loopback. Direct Google and external
// Chrome comparison runs are separate opt-ins. Notification Center is simulated.
const sites = {
  'push-signops': { url: 'https://signops.dev/tools/web-push-test/', button: 'allow and subscribe' },
  'push-playground': { url: 'https://push.foo/', button: '1. subscribe this device', keyPath: '/vapid-public-key' },
  'push-magicbell': { url: 'https://www.magicbell.com/test/web-push', button: 'enable web-push notifications' },
  'push-reddit': { url: 'https://www.reddit.com/' },
  'push-youtube': { url: 'https://www.youtube.com/', fallback: true },
  'push-ntfy': { url: 'https://ntfy.sh/app' }
}

function clickSubscribe(text) {
  const buttons = [...document.querySelectorAll('button')].filter(b => b.innerText.trim().toLowerCase() === text && !b.disabled)
  if (buttons.length !== 1) return false
  const button = buttons[0]
  button.scrollIntoView({ behavior: 'instant', block: 'center' })
  const r = button.getBoundingClientRect()
  if (!button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))) return false
  button.click()
  return true
}

function notificationPrompt(text, allow) {
  const card = document.querySelector('[aria-labelledby=site-request]:not([inert])')
  if (card?.querySelector('#site-request')?.textContent !== text) return false
  const button = [...card.querySelectorAll('button:enabled')].find(b => b.innerText.trim() === 'Allow')
  if (button && allow) button.click()
  return !!button
}

function validateGoogle(names, receiver, env, mode) {
  if (mode !== true && (mode !== 'site' || names[0] !== 'push-signops')) throw Error('The direct site sender is limited to SignOps')
  if (names.length !== 1 || !Object.hasOwn(sites, names[0]) || !sites[names[0]].button || receiver ||
      env.CI || env.NODE_DEBUG || env.SSLKEYLOGFILE || env.ECE_KEYLOG || env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    throw Error('Use --google-push alone with one public push demo in a safe local environment')
  }
}

async function run(options) {
  if (options.receiver) return probe(options)
  // Count Node child processes during the whole site journey without recording
  // commands or arguments. Chromium's own renderer processes are managed natively.
  const launches = require('node:diagnostics_channel').channel('child_process')
  let spawned = false
  let settings
  const observe = () => { spawned = true }
  launches.subscribe(observe)
  try {
    if (options.googlePush) {
      const { req, invoke, until } = options
      const url = 'openarc://browser-settings/privacy/content/notifications'
      const tabId = await invoke('tab.new', { url })
      const page = await until(async () => {
        const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
        const wc = id && req('electron').webContents.fromId(id)
        return wc?.getURL() === url && !wc.isLoading() && wc
      }, 'regular profile settings')
      const act = (...args) => {
        if (page.getURL() !== url) throw Error('Settings tab navigated')
        return page.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
      }
      if (options.relay || !(await act('browser.info')).webPushConfigured) throw Error('Build OpenArc with OPENARC_PUSH_PROVIDER=google before the direct test')
      await until(() => page.executeJavaScript('document.body.innerText.includes("Keep OpenArc running to receive notifications.")'), 'background delivery status in Settings')
      if (page.getURL() !== url) throw Error('Settings tab navigated')
      const preview = await require('./capture-view.cjs')(page)
      await require('node:fs/promises').writeFile(require('node:path').join(options.dir, 'push-settings.png'), preview, { flag: 'wx', mode: 0o600 })
      settings = { act, url, tabId }
    }
    const result = await probe({ ...options, settings })
    if (settings) result.checks.backgroundSettings = true
    result.checks.noExternalProcess = !spawned
    if (spawned) result.failed.push('noExternalProcess')
    return result
  } finally {
    launches.unsubscribe(observe)
    if (settings) {
      const origin = new URL(sites[options.site].url).origin
      await settings.act('browser.resetPermissions', { origin })
    }
  }
}

async function probe({ req, site, relay, invoke, until, posted, receiver, googlePush, settings }) {
  const { webContents, BaseWindow } = req('electron')
  const { url, button, keyPath, fallback = false } = sites[site]
  const { origin, hostname } = new URL(url)
  const checks = {}
  const sender = googlePush && require('./push-reference.cjs')
  const direct = sender && sender.fixture()
  const tabId = await invoke('tab.new', { url })
  const page = await until(async () => {
    const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
    const wc = id && webContents.fromId(id)
    return wc && wc.getURL().startsWith(origin + '/') && wc
  }, 'public site', 32000)
  const call = (fn, ...args) => {
    if (new URL(page.getURL()).origin !== origin) throw Error('Site changed origin')
    return page.executeJavaScript('(' + fn.toString() + ')(...' + JSON.stringify(args) + ')', true)
  }
  const scope = await until(() => call(async () => {
    const registrations = await navigator.serviceWorker.getRegistrations()
    if (registrations.length !== 1 || registrations[0].active?.state !== 'activated') return
    if (Notification.permission !== 'default' || await registrations[0].pushManager.getSubscription()) throw Error('Not a fresh site')
    return registrations[0].scope
  }), 'one activated service worker', 40000)
  if (new URL(scope).origin !== origin) throw Error('Unexpected service worker origin')
  const session = page.session
  const overlay = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
  const permit = allow => {
    if (new URL(page.getURL()).origin !== origin) throw Error('Site changed origin')
    if (!BaseWindow.getAllWindows().some(w => w.contentView.children.some(v => v.webContents === overlay && v.getVisible()))) return false
    const expected = 'Allow ' + hostname + ' to send you notifications?'
    return overlay.executeJavaScript('(' + notificationPrompt.toString() + ')(' + JSON.stringify(expected) + ', ' + allow + ')')
  }
  const subscribe = () => call(async key => {
    const [worker] = await navigator.serviceWorker.getRegistrations()
    const sub = await worker.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
    return sub.toJSON()
  }, googlePush ? direct.key : relay.key)
  // Only this explicit test lets the public demo send to its own fresh subscription.
  if (googlePush === 'site') {
    if (page.getURL() !== url || url !== 'https://signops.dev/tools/web-push-test/') throw Error('Unexpected demo page')
    await until(() => call(clickSubscribe, button), 'site subscription control', 15000)
    await until(() => permit(false), 'notification card', 15000)
    checks.permission = await permit(true)
    const route = await until(() => call(async () => {
      const registration = await navigator.serviceWorker.ready
      const sub = await registration.pushManager.getSubscription()
      if (sub && document.querySelector('button[data-act="send"]:enabled')) return sub.endpoint.startsWith('https://fcm.googleapis.com/wp/') ? 'production' : 'other'
    }), 'site registration', 35000)
    if (route !== 'production') throw Error('Expected a Google production registration')
    checks.googleEndpoint = true
    const sample = direct.challenge.toString()
    checks.sent = await call(value => {
      const input = document.querySelector('[data-tool] textarea')
      const send = document.querySelector('button[data-act="send"]:enabled')
      if (!input || !send) return false
      input.value = JSON.stringify({ title: 'OpenArc test', body: value })
      input.dispatchEvent(new Event('input', { bubbles: true }))
      send.click()
      return true
    }, sample)
    checks.accepted = await until(() => call(() => /\b201\b/.test(document.querySelector('[data-chip="status"]')?.textContent)), 'site sender 201', 20000)
    checks.payloadMatches = await until(() => call(value => document.querySelector('[data-out="got"]')?.textContent.includes(value), sample), 'site payload confirmation', 35000)
    checks.singleAlert = posted.length === 1 && posted[0].body === sample
    checks.unsubscribed = await call(clickSubscribe, 'unsubscribe') && await until(() => call(async () => !(await (await navigator.serviceWorker.ready).pushManager.getSubscription())), 'site unsubscribe')
    return {
      checks, failed: Object.keys(checks).filter(key => !checks[key]),
      worker: 'SignOps with tab open', sender: 'public demo button', frame: 'OpenArc direct Google production', relay: 'none', notificationCenter: 'simulated'
    }
  }
  let pending
  if (keyPath) await until(() => call(path => performance.getEntriesByType('resource').some(r => new URL(r.name).pathname.endsWith(path) && r.responseEnd), keyPath), 'public sender key', 15000)
  if (button && !googlePush) await until(() => call(clickSubscribe, button), 'visible site subscribe button', 15000)
  else pending = subscribe().catch(() => null)
  await until(() => permit(false), 'notification consent for expected host', 15000)
  // Some demos fetch their public VAPID key on click. Cut off the site before
  // granting permission, so it cannot post a local subscription to its backend.
  const bypass = googlePush ? { proxyBypassRules: 'android.clients.google.com;mtalk.google.com' } : {}
  await session.setProxy({ mode: 'fixed_servers', proxyRules: '127.0.0.1:1', ...bypass })
  await session.closeAllConnections()
  if (await session.resolveProxy(url) !== 'PROXY 127.0.0.1:1' || await session.resolveProxy(googlePush ? 'https://mtalk.google.com:5228' : relay.origin) !== 'DIRECT') throw Error('Failed to isolate site')
  if (!await permit(true)) throw Error('Consent card changed')
  if (button && !googlePush) {
    await until(() => relay.channels.size === 1, 'site subscription')
    checks.siteSubscribed = await call(async () => {
      const [worker] = await navigator.serviceWorker.getRegistrations()
      const subscription = await worker.pushManager.getSubscription()
      return !!subscription && subscription.unsubscribe()
    })
    await until(() => !relay.channels.size, 'release site subscription')
  }
  const subscription = await (pending || subscribe())
  const subscribedAt = Date.now()
  if (googlePush) {
    if (sender.pushRoute(subscription?.endpoint) !== 'production') throw Error('Expected OpenArc to issue a production Google subscription')
    checks.googleEndpoint = true
  } else if (!subscription || relay.channels.get(subscription.endpoint)?.key !== relay.key) throw Error('Missing local subscription')
  checks.permission = await call(() => Notification.permission === 'granted')
  const workers = session.serviceWorkers
  const running = () => Object.entries(workers.getAllRunning()).find(([, info]) => info.scope === scope)
  // Close the last client first. A still-loading page can immediately wake
  // its worker again on the next fetch, before we send anything.
  const controlURL = settings?.url ?? relay.origin + '/control'
  const controlId = settings?.tabId ?? await invoke('tab.new', { url: controlURL })
  const control = await until(async () => {
    const id = (await invoke('state.get')).tabs[controlId]?.webContentsId
    const wc = id && webContents.fromId(id)
    return wc?.getURL() === controlURL && wc.session === session && wc
  }, 'same-session control tab')
  await invoke('tab.close', { tabId })
  await until(() => page.isDestroyed(), 'site tab closed')
  const active = running()
  if (active) {
    control.debugger.attach('1.3')
    try {
      await control.debugger.sendCommand('ServiceWorker.enable')
      await control.debugger.sendCommand('ServiceWorker.stopWorker', { versionId: active[0] })
      await until(() => !running(), 'worker stopped')
    } finally {
      control.debugger.detach()
    }
  }
  const checkIdle = () => {
    if (running() || webContents.getAllWebContents().some(w => w.getURL().startsWith(origin + '/'))) throw Error('Site still active')
  }
  checkIdle()
  const title = 'Test OpenArc'
  const body = googlePush ? direct.challenge.toString() : 'Ephemeral local test'
  const payload = { title, body, content: body, message: body, notification: { title, body }, data: { title, body } }
  if (googlePush) {
    const responses = []
    const send = async () => {
      const message = sender.prepare({ ...direct, challenge: Buffer.from(JSON.stringify(payload)) }, subscription)
      const elapsed = Date.now() - subscribedAt
      try {
        const status = await sender.send(message, fetch)
        responses.push({ elapsed, status })
        return status
      } catch { throw Error('Google test post failed') }
    }
    checks.stoppedBeforeSend = true
    checks.accepted = await send() === 201
    if (checks.accepted) await until(() => posted.length, 'background Google notification', 35000)
    checks.workerRestarted = !!running()
    checks.payloadMatches = posted[0]?.body === body
    await settings.act('browser.setPermission', { origin, permission: 'notifications', setting: 'block' })
    await new Promise(resolve => setTimeout(resolve, 1800))
    checks.endpointRetired = await send() === 410
    checks.singleAlert = posted.length === 1
    return {
      checks, failed: Object.keys(checks).filter(key => !checks[key]),
      worker: 'public site, signed out', sender: 'ephemeral encrypted fixture', responses,
      frame: 'OpenArc direct Google production', relay: 'none', notificationCenter: 'simulated'
    }
  }
  const { status, ack, delivery } = await relay.send(subscription, payload, undefined, { receiver, checkIdle })
  if (receiver) checks.chromeReceivedWithNoClients = delivery?.matched === true
  checks.accepted = status === 201
  checks.acknowledged = ack?.code === 100
  checks.workerRestarted = !!running()
  checks.singleAlert = posted.length === 1 && ack?.posts === 1
  checks.expectedAlert = (posted[0]?.body === 'This site has been updated in the background.') === fallback
  if (button) checks.payloadMatches = posted[0]?.body === body
  return {
    checks, failed: Object.keys(checks).filter(key => !checks[key]),
    worker: 'public site, signed out', sender: 'local encrypted fixture',
    frame: delivery ? delivery.version + ' via Google ' + delivery.route + ', outer test envelope' : 'direct Autopush',
    relay: 'loopback', notificationCenter: 'simulated', alert: fallback ? 'browser' : 'site'
  }
}

module.exports = { sites, run, validateGoogle }
