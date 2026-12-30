// Real loopback page and worker, simulated Notification Center. Transport runs separately.
// Run the same probes in the document and in the service worker's own global scope.
async function inspectRegistration(registration) {
  const filterError = new Error('Filter failed')
  let tagReads = 0
  const filter = {
    get tag() {
      tagReads++
      return 'fixture'
    }
  }
  const read = async (fn) => {
    let timer
    try {
      return await Promise.race([fn(), new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 5000) })])
    } catch (error) {
      if (error === filterError) return 'filterError'
      return error.name
    } finally {
      clearTimeout(timer)
    }
  }
  const queryMs = {}
  const notifications = async (name, ...args) => {
    const start = performance.now()
    const result = await read(async () => (await registration.getNotifications(...args)).length)
    queryMs[name] = Math.round(performance.now() - start)
    return result
  }
  const manager = registration.pushManager
  const silent = await read(() => manager.permissionState({ userVisibleOnly: false }))
  const omitted = await read(() => manager.permissionState())
  const [permission, notificationsQuery, pushQuery, permissionState, getSubscription, getNotifications, nullOptions, filtered, invalidReceiver, invalidFilter] = await Promise.all([
    read(() => self.Notification?.permission ?? 'unavailable'),
    read(async () => (await navigator.permissions.query({ name: 'notifications' })).state),
    read(async () => (await navigator.permissions.query({ name: 'push', userVisibleOnly: true })).state),
    manager ? read(() => manager.permissionState({ userVisibleOnly: true })) : 'unavailable',
    manager ? read(async () => (await manager.getSubscription()) === null ? 'none' : 'present') : 'unavailable',
    notifications('omitted'),
    notifications('nullOptions', null),
    notifications('filtered', filter),
    read(() => registration.getNotifications.call({})),
    read(() => registration.getNotifications({ get tag() { throw filterError } }))
  ])
  const workerAlias = typeof document === 'undefined' && !!self.chrome && self.browser === self.chrome
  const privileged = !!(self.openarc || self.require || self.process?.versions?.electron || self.chrome?.runtime?.id || self.browser?.runtime?.id || workerAlias)
  return { permission, notificationsQuery, pushQuery, permissionState, silent, omitted, getSubscription, getNotifications, nullOptions, filtered, queryMs, tagReads, invalidReceiver, invalidFilter, privileged, pushEvent: typeof self.PushEvent, showNotification: typeof registration.showNotification }
}

async function exercise(registration, operation, tag, title) {
  if (operation === 'probe') return inspectRegistration(registration)
  if (operation === 'validate') {
    const rejection = async (fn) => {
      try {
        await fn()
        return 'accepted'
      } catch (error) {
        return error.name
      }
    }
    return {
      receiver: await rejection(() => registration.showNotification.call({}, 'Invalid receiver')),
      missing: await rejection(() => registration.showNotification()),
      tag: await rejection(() => registration.showNotification('Missing tag', { renotify: true })),
      vibrate: await rejection(() => registration.showNotification('Conflicting settings', { silent: true, vibrate: [10] })),
      clone: await rejection(() => registration.showNotification('Uncloneable data', { data: () => {} }))
    }
  }
  if (operation === 'show') {
    const data = { nested: { title } }
    const shown = registration.showNotification(title, {
      body: 'Loopback notification', tag, silent: true, actions: [{ action: 'open', title: 'Open' }], data
    })
    data.nested.title = 'Mutated after posting'
    return (await shown) === undefined
  }
  if (operation === 'denied') {
    try {
      await registration.showNotification('Blocked', { silent: true })
      return 'accepted'
    } catch (error) {
      return error.name
    }
  }
  const matches = await registration.getNotifications({ tag })
  if (operation === 'close') {
    for (const notification of matches) notification.close()
    return matches.length
  }
  if (operation !== 'query') throw Error('Unknown test operation')
  const current = matches[0]
  const result = {
    all: (await registration.getNotifications(null)).map(item => item.title),
    matches: matches.map(item => item.title),
    notification: current instanceof Notification,
    data: current?.data?.nested?.title,
    body: current?.body,
    silent: current?.silent,
    tag: current?.tag,
    action: current?.actions?.[0]?.action,
    actionTitle: current?.actions?.[0]?.title
  }
  if (current?.data?.nested) current.data.nested.title = 'Mutated after reading'
  return result
}

function installWorker() {
  self.addEventListener('message', event => {
    const port = event.ports[0]
    if (!port || !Array.isArray(event.data)) return
    event.waitUntil(exercise(self.registration, ...event.data).then(
      value => port.postMessage({ value }),
      error => port.postMessage({ error: String(error) })
    ).finally(() => port.close()))
  })
  const report = event => {
    const notification = event.notification
    if (event.type === 'notificationclick') notification.close()
    let accepted = false
    event.waitUntil(new Promise(resolve => setTimeout(resolve, 30)).then(async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      for (const client of clients) client.postMessage({
        type: event.type, accepted, permission: Notification.permission, action: event.action, tag: notification.tag, title: notification.title, data: notification.data?.nested?.title
      })
    }))
    accepted = true
  }
  self.addEventListener('notificationclick', report)
  self.addEventListener('notificationclose', report)
}

async function installPage() {
  await navigator.serviceWorker.register('/sw.js')
  let readyTimer
  try {
    window.registration = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise((_, reject) => { readyTimer = setTimeout(() => reject(Error('No active service worker')), 5000) })
    ])
  } finally {
    clearTimeout(readyTimer)
  }
  window.interactions = []
  navigator.serviceWorker.addEventListener('message', event => interactions.push(event.data))
  window.run = async (target, ...args) => {
    const worker = registration.active
    const channel = new MessageChannel()
    let timer
    try {
      return await Promise.race([
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Error('No ' + target + ' response to ' + args[0] + ' (' + worker?.state + ')')), 8000)
        }),
        target === 'page' ? exercise(registration, ...args) : new Promise((resolve, reject) => {
          channel.port1.onclose = () => reject(Error('Worker reply port closed during ' + args[0]))
          channel.port1.onmessageerror = () => reject(Error('Worker result could not be decoded'))
          channel.port1.onmessage = event => event.data.error ? reject(Error(event.data.error)) : resolve(event.data.value)
          worker.postMessage(args, [channel.port2])
        })
      ])
    } finally {
      clearTimeout(timer)
      channel.port1.onclose = null
      channel.port1.close()
      channel.port2.close()
    }
  }
}

module.exports = async (req) => {
  const { app, Notification, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || globalThis.__systemAccess?.notifications !== 'granted' || !Array.isArray(globalThis.__notifications)) throw Error('Requires isolated development instance with simulated notification access')
  const shell = webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires an empty test profile')
  const shared = inspectRegistration.toString() + '\n' + exercise.toString() + '\n'
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript' })
      return response.end(shared + '(' + installWorker.toString() + ')()')
    }
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>OpenArc Web Push test</title>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { show, close } = Notification.prototype
  const posted = []
  const closed = new Set()
  Notification.prototype.show = function () {
    posted.push(this)
    setImmediate(() => this.emit('show', {}))
  }
  Notification.prototype.close = function () {
    closed.add(this)
  }
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tabId = await invoke('tab.new', { url })
    const page = await require('./wait-for-startup.cjs')('persistent notifications', async () => {
      const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
      const wc = id && webContents.fromId(id)
      return wc && wc.getURL() === url && !wc.isLoading() && wc
    })
    await page.executeJavaScript(shared + '(' + installPage.toString() + ')()')
    const run = (...args) => page.executeJavaScript('run(...' + JSON.stringify(args) + ')')
    const both = async (...args) => {
      const [page, worker] = await Promise.all([run('page', ...args), run('worker', ...args)])
      return { page, worker }
    }
    const set = (setting) => invoke('site.setPermission', { tabId, permission: 'notifications', setting })
    const checks = {}
    const samples = {}
    const until = async (read, label) => {
      const deadline = Date.now() + 5000
      do {
        const value = await read()
        if (value) return value
        await wait(25)
      } while (Date.now() < deadline)
      throw Error('Timed out waiting for ' + label)
    }
    const sample = async (phase, setting, expected) => {
      if (setting) await set(setting)
      await until(async () => await page.executeJavaScript('Notification.permission') === expected, phase + ' permission')
      const result = samples[phase] = await both('probe')
      const status = expected === 'default' ? 'prompt' : expected
      for (const context of ['page', 'worker']) {
        const data = result[context]
        const prefix = phase + '.' + context + '.'
        checks[prefix + 'isolated'] = !data.privileged
        checks[prefix + 'permission'] = data.permission === (context === 'worker' && expected === 'default' ? 'denied' : expected)
        checks[prefix + 'notificationDescriptor'] = data.notificationsQuery === status
        checks[prefix + 'pushDescriptor'] = data.pushQuery === status
        checks[prefix + 'managerPermission'] = data.permissionState === status
        checks[prefix + 'visibleOnly'] = data.omitted === 'NotSupportedError' && data.silent === 'NotSupportedError'
        checks[prefix + 'noSubscription'] = data.getSubscription === 'none'
        checks[prefix + 'querySettles'] = data.getNotifications === 0
        checks[prefix + 'nullOptions'] = data.nullOptions === 0
        checks[prefix + 'filteredQuerySettles'] = data.tagReads === 1 && data.filtered === 0
        checks[prefix + 'nativeValidation'] = data.invalidReceiver === 'TypeError' && data.invalidFilter === 'filterError'
      }
    }
    await sample('initial', null, 'default')
    const unconfigured = await page.executeJavaScript(`(async () => {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      const applicationServerKey = await crypto.subtle.exportKey('raw', pair.publicKey)
      const original = Notification.requestPermission
      let requests = 0
      Notification.requestPermission = async () => { requests++; return 'denied' }
      try {
        await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey })
      } catch (error) { return [error.name, requests, Notification.permission] }
      finally { Notification.requestPermission = original }
    })()`)
    checks.noUnconfiguredPrompt = unconfigured?.[0] === 'NotSupportedError' && unconfigured[1] === 0 && unconfigured[2] === 'default'
    await sample('allowed', 'allow', 'granted')
    if (!checks['allowed.page.querySettles'] || !checks['allowed.worker.querySettles']) throw Error('Persistent notification bridge unavailable')
    const invalid = samples.invalid = await both('validate')
    for (const [context, errors] of Object.entries(invalid)) {
      checks[context + '.showValidation'] = errors.receiver === 'TypeError' && errors.missing === 'TypeError' && errors.tag === 'TypeError' && errors.vibrate === 'TypeError' && errors.clone === 'DataCloneError'
    }
    checks.noInvalidPost = posted.length === 0
    const post = async (sender, tag, title) => {
      const index = posted.length
      checks[title + '.show'] = await run(sender, 'show', tag, title)
      const notification = await until(() => posted[index], title + ' display')
      checks[title + '.native'] = posted.length === index + 1 && notification.body === 'Loopback notification' && notification.silent && notification.actions?.[0]?.text === 'Open'
      return notification
    }
    const original = await post('page', 'updates', 'Original')
    await page.executeJavaScript(`registration.getNotifications({ tag: 'updates' }).then(items => { window.oldNotification = items[0] })`)
    const other = await post('worker', 'independent', 'Other')
    const replacement = await post('worker', 'updates', 'Replacement')
    checks.replacementClosedOriginal = closed.has(original) && !closed.has(other)
    checks.repeatedClose = await page.executeJavaScript('oldNotification.close(), oldNotification.close() === undefined')
    original.emit('close', {})
    const rows = samples.replacement = await both('query', 'updates')
    for (const [context, row] of Object.entries(rows)) {
      checks[context + '.replacement'] = row.matches.join() === 'Replacement' && row.all.sort().join() === 'Other,Replacement'
      checks[context + '.details'] = row.notification && row.body === 'Loopback notification' && row.silent && row.tag === 'updates'
      checks[context + '.action'] = row.action === 'open' && row.actionTitle === 'Open'
      checks[context + '.clonedAtPost'] = row.data === 'Replacement'
    }
    checks.clonedAtRead = (await run('page', 'query', 'updates')).data === 'Replacement'
    checks.otherTag = (await run('worker', 'query', 'independent')).matches.join() === 'Other'
    checks.missingTag = (await run('page', 'query', 'missing')).matches.length === 0
    checks.scriptClose = await run('worker', 'close', 'independent') === 1
    await until(() => closed.has(other), 'script close')
    other.emit('close', {})
    checks.removed = (await run('page', 'query', 'independent')).all.join() === 'Replacement'
    const interactions = () => page.executeJavaScript('interactions.slice()')
    const interact = async (item, event, title, tag, count) => {
      if (event === 'action') item.emit(event, { actionIndex: 0 }, 0)
      else item.emit(event, {})
      const detail = await until(async () => (await interactions())[count - 1], event + ' callback')
      checks[event + '.event'] = detail.type === (event === 'close' ? 'notificationclose' : 'notificationclick') && detail.accepted
      checks[event + '.permission'] = detail.permission === 'granted'
      checks[event + '.action'] = detail.action === (event === 'action' ? 'open' : '')
      checks[event + '.payload'] = detail.title === title && detail.tag === tag && detail.data === title
      checks[event + '.removed'] = (await run('worker', 'query', tag)).matches.length === 0
    }
    await interact(replacement, 'action', 'Replacement', 'updates', 1)
    const clicked = await post('page', 'click', 'Clicked')
    const running = () => Object.entries(page.session.serviceWorkers.getAllRunning()).find(([, info]) => info.scope === url)
    const [versionId] = await until(running, 'loopback worker')
    page.debugger.attach('1.3')
    try {
      await page.debugger.sendCommand('ServiceWorker.enable')
      await page.debugger.sendCommand('ServiceWorker.stopWorker', { versionId })
      await until(() => !running(), 'worker shutdown')
    } finally {
      page.debugger.detach()
    }
    await interact(clicked, 'click', 'Clicked', 'click', 2)
    checks.wokeWorker = running()?.[0] === versionId
    await interact(await post('worker', 'close', 'Dismissed'), 'close', 'Dismissed', 'close', 3)
    const revoked = await post('worker', 'revocation', 'Revoked')
    await sample('blocked', 'block', 'denied')
    const count = posted.length
    const denied = samples.denied = await both('denied')
    checks.blockedDisplay = denied.page === 'TypeError' && denied.worker === 'TypeError' && posted.length === count
    checks.revokedClosed = closed.has(revoked)
    revoked.emit('click', {})
    await sample('reset', 'ask', 'default')
    await sample('reallowed', 'allow', 'granted')
    await sample('final', 'ask', 'default')
    await wait(100)
    samples.interactions = await interactions()
    checks.onlyUserEvents = samples.interactions.length === 3
    checks.unregistered = await page.executeJavaScript('registration.unregister()')
    return { checks, failed: Object.keys(checks).filter((key) => !checks[key]), samples, notificationCenter: 'simulated', subscriptionDelivery: 'separate' }
  } finally {
    Notification.prototype.show = show
    Notification.prototype.close = close
    server.close()
  }
}
