// Notification data must survive both context isolation and the renderer/main IPC hop.
// See https://notifications.spec.whatwg.org/#create-a-notification and Blink's notification_data.cc.
function installValues(registration) {
  const observations = Promise.all([{ name: 'notifications' }, { name: 'push', userVisibleOnly: true }].map(async descriptor => {
    const status = await navigator.permissions.query(descriptor)
    const events = []
    status.onchange = () => events.push(status.state)
    return { status, events }
  }))
  const values = {
    nested: () => ({ list: [{ label: 'Reminder 🌍', enabled: false }], missing: undefined, empty: null }),
    date: () => new Date(1234567891234),
    bytes: () => new Uint8Array([20, 0, 128, 255, 10]).subarray(1, 4),
    map: () => new Map([['messages', { unread: 7 }]]),
    graph: () => {
      const node = { id: 'shared' }
      const data = { a: node, b: [node] }
      data.parent = data
      return data
    },
    blob: () => new Blob(['Café 🌎'], { type: 'text/plain' })
  }
  const valid = {
    nested: data => data?.list?.[0]?.label === 'Reminder 🌍' && data.list[0].enabled === false && Object.hasOwn(data, 'missing') && data.missing === undefined && data.empty === null,
    date: data => data instanceof Date && data.getTime() === 1234567891234,
    bytes: data => data instanceof Uint8Array && data.byteOffset === 1 && data.buffer.byteLength === 5 && data.join() === '0,128,255',
    map: data => data instanceof Map && data.get('messages')?.unread === 7,
    graph: data => data?.parent === data && data?.a?.id === 'shared' && data.a === data.b?.[0],
    blob: async data => data instanceof Blob && data.type === 'text/plain' && (await data.text()) === 'Café 🌎'
  }
  return async (method, owner, name) => {
    if (method === 'permissions') {
      const observed = await observations
      return {
        direct: Notification.permission, manager: await registration.pushManager.permissionState({ userVisibleOnly: true }),
        observed: observed.map(({ status, events }) => ({ name: status.name, state: status.state, events: events.slice() }))
      }
    }
    if (method === 'invalid') {
      const cases = {
        uncloneable: { data: { handler() {} } },
        symbol: { data: Symbol('uncloneable') },
        missingTitle: { actions: [{ action: 'open' }] },
        invalidType: { actions: [{ action: 'open', title: 'Open', type: 'unexpected' }] },
        buttonPlaceholder: { actions: [{ action: 'open', title: 'Open', placeholder: 'Type here' }] },
        invalidDirection: { dir: 'sideways' }
      }
      const results = {}
      for (const [field, options] of Object.entries(cases)) {
        try {
          await registration.showNotification('Invalid ' + field, options)
          results[field] = 'accepted'
        } catch (error) {
          results[field] = error.name
        }
      }
      return results
    }
    const tag = owner + '-' + name
    if (method === 'post') {
      if (name === 'blob' && typeof Blob === 'undefined') return 'unavailable'
      const data = name === 'actions' ? null : values[name]()
      const options = name === 'actions' ? {
        tag, body: 'Two choices', lang: 'en', dir: 'ltr', timestamp: 1234567891234, renotify: true, requireInteraction: true,
        vibrate: [12, 45, 12000, 100],
        actions: [
          { action: 'open', title: 'Open', icon: '/icon.png' },
          { action: 'reply', title: 'Reply', type: 'text', placeholder: 'Reply here' },
          { action: 'more', title: 'More' }
        ]
      } : { tag, data, silent: true }
      const post = registration.showNotification(tag, options)
      if (name === 'nested') data.list[0].label = 'updated'
      if (name === 'date') data.setTime(0)
      if (name === 'bytes') data.fill(0)
      if (name === 'map') data.clear()
      if (name === 'graph') data.a.id = 'updated'
      if (name === 'actions') options.actions[0].title = 'updated'
      await post
      return 'posted'
    }
    const matches = await registration.getNotifications({ tag })
    const item = matches[0]
    if (matches.length !== 1 || item.title !== tag) return { missing: true }
    if (name === 'actions') {
      const [button, reply] = item.actions
      return {
        metadata: item.body === 'Two choices' && item.lang === 'en' && item.dir === 'ltr' && item.timestamp === 1234567891234 && item.renotify && item.requireInteraction,
        defaultSilent: item.silent === false,
        vibration: item.vibrate.join() === '12,45,10000' && Object.isFrozen(item.vibrate) && item.vibrate === item.vibrate,
        max: item.actions.length === Math.min(Notification.maxActions, 3),
        frozen: item.actions === item.actions && Object.isFrozen(item.actions) && item.actions.every(action => Object.isFrozen(action)),
        button: button?.title === 'Open' && button.action === 'open' && button.icon === self.origin + '/icon.png' && button.type === 'button' && button.placeholder === null,
        reply: reply?.type === 'text' && reply.action === 'reply' && reply.placeholder === 'Reply here'
      }
    }
    const data = item.data
    const result = { valid: await valid[name](data), stable: data === item.data }
    if (name === 'nested' && result.valid) data.list[0].label = 'local edit'
    return result
  }
}

function installWorker() {
  const run = installValues(self.registration)
  self.addEventListener('message', event => {
    const port = event.ports[0]
    if (!port) return
    event.waitUntil(run(...event.data).then(value => port.postMessage(value), error => port.postMessage({ error: error.name })).finally(() => port.close()))
  })
}

async function installDocument() {
  const registration = await navigator.serviceWorker.ready
  self.runValues = installValues(registration)
  self.workerValues = (...args) => new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    const timer = setTimeout(() => {
      port1.close()
      reject(Error('Worker did not return ' + args.join('/')))
    }, 8000)
    port1.onmessage = event => {
      clearTimeout(timer)
      port1.close()
      resolve(event.data)
    }
    registration.active.postMessage(args, [port2])
  })
  return true
}

module.exports = async (req, dir) => {
  const { app, Notification, webContents } = req('electron')
  const posted = globalThis.__notifications
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
    !dir || app.commandLine.getSwitchValue('user-data-dir') !== req('node:path').join(dir, 'profile') || process.env.OA_TEST_WINDOW !== 'desktop' ||
    globalThis.__systemAccess?.notifications !== 'granted' || !Array.isArray(posted) || posted.length) throw Error('Requires a fresh isolated development instance with simulated notification access')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Expected an empty profile')
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/sw.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript' })
      return response.end(installValues.toString() + '\n(' + installWorker.toString() + ')()')
    }
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Notification values</title>' + (request.url === '/' ? '<iframe src="/child"></iframe>' : ''))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const close = Notification.prototype.close
  try {
    Notification.prototype.close = () => {}
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tabId = await invoke('tab.new', { url })
    const page = await require('./wait-for-startup.cjs')('notification values', async () => {
      const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
      const wc = id && webContents.fromId(id)
      return wc && wc.getURL() === url && !wc.isLoading() && wc
    })
    const frame = page.mainFrame.frames.find(child => child.url === url + 'child')
    if (!frame) throw Error('Missing same-origin frame')
    await page.executeJavaScript('navigator.serviceWorker.register("/sw.js").then(() => true)')
    const setup = installValues.toString() + '\n(' + installDocument.toString() + ')()'
    const bounded = async operation => {
      let timer
      try {
        return await Promise.race([operation, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Notification operation timed out')), 10000) })])
      } finally {
        clearTimeout(timer)
      }
    }
    await bounded(Promise.all([page.executeJavaScript(setup), frame.executeJavaScript(setup)]))
    const contexts = ['page', 'frame', 'worker']
    const run = (context, ...args) => bounded((context === 'frame' ? frame : page).executeJavaScript(
      (context === 'worker' ? 'workerValues' : 'runValues') + '(...' + JSON.stringify(args) + ').catch(error => ({error:error.name}))'
    ))
    const checks = {}
    const samples = {}
    const gaps = []
    const changes = []
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms))
    const status = async (label, setting, expected) => {
      if (setting) {
        await invoke('site.setPermission', { tabId, permission: 'notifications', setting })
        if (changes.at(-1) !== expected) changes.push(expected)
      }
      for (const context of contexts) {
        const direct = expected === 'prompt' ? (context === 'worker' ? 'denied' : 'default') : expected
        const key = label + '.' + context
        const deadline = Date.now() + 2500
        let value
        do {
          value = await run(context, 'permissions')
          if (value.direct === direct && value.observed?.every(entry => entry.events.length >= changes.length)) break
          await pause(40)
        } while (Date.now() < deadline)
        samples[key] = value
        checks[key + '.permission'] = value.direct === direct && value.manager === expected
        checks[key + '.status'] = value.observed?.length === 2 && value.observed.every(entry => entry.name === 'notifications' && entry.state === expected)
        checks[key + '.events'] = value.observed?.every(entry => entry.events.join() === changes.join()) === true
      }
    }
    await status('initial', null, 'prompt')
    await status('allowed', 'allow', 'granted')
    await status('unchanged', 'allow', 'granted')
    for (const context of contexts) {
      const errors = samples[context + '.invalid'] = await run(context, 'invalid')
      for (const key of ['uncloneable', 'symbol', 'missingTitle', 'invalidType', 'buttonPlaceholder', 'invalidDirection']) {
        checks[context + '.' + key] = errors[key] === (['uncloneable', 'symbol'].includes(key) ? 'DataCloneError' : 'TypeError')
      }
    }
    checks.noInvalidDisplay = posted.length === 0
    for (const [index, owner] of contexts.entries()) {
      const reader = contexts[(index + 1) % contexts.length]
      for (const name of ['nested', 'date', 'bytes', 'map', 'graph', 'blob', 'actions']) {
        const key = owner + '.' + name
        const result = samples[key] = { posted: await run(owner, 'post', owner, name) }
        if (result.posted === 'unavailable' && name === 'blob') {
          gaps.push('Blob unavailable in ' + owner)
          continue
        }
        checks[key + '.posted'] = result.posted === 'posted'
        if (!checks[key + '.posted']) continue
        result.read = await run(reader, 'read', owner, name)
        checks[key + '.found'] = !result.read.error && !result.read.missing
        for (const [property, value] of Object.entries(result.read)) checks[key + '.' + property] = value === true && property !== 'missing'
        if (name === 'nested') checks[key + '.freshCopy'] = (await run(owner, 'read', owner, name)).valid === true
      }
    }
    await status('blocked', 'block', 'denied')
    await status('reset', 'ask', 'prompt')
    checks.removed = await page.executeJavaScript('navigator.serviceWorker.ready.then(registration => registration.unregister())')
    return { checks, samples, gaps, failed: Object.keys(checks).filter(key => checks[key] !== true), notificationCenter: 'simulated' }
  } finally {
    Notification.prototype.close = close
    server.close()
    server.closeAllConnections()
  }
}
