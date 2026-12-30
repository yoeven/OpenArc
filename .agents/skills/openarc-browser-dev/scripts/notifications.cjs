// Real website permission requests, with no system banner or remote push subscription.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  if (!app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') || globalThis.__systemAccess?.notifications !== 'granted') throw Error('Requires bg-instance with mocked notification authorization')
  const view = (name) => webContents.getAllWebContents().find((wc) => wc.getURL().includes('view=' + name))
  const shell = view('shell')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Requires an empty test profile')
  const checks = {}
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/sw.js') return response.writeHead(200, { 'Content-Type': 'application/javascript' }).end('self.addEventListener("install", () => self.skipWaiting())')
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>OpenArc notifications test</title><p>Notification permission test</p>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const open = async (path) => {
      const id = await invoke('tab.new', { url: url + path })
      await wait(650)
      const page = webContents.fromId((await state()).tabs[id].webContentsId)
      await page.executeJavaScript(`(async () => {
        window.changes = []
        window.permissionStatus = await navigator.permissions.query({name: 'notifications'})
        permissionStatus.onchange = () => changes.push(permissionStatus.state)
      })()`)
      return { id, page }
    }
    const { page: other } = await open('peer')
    const { id: tabId, page } = await open('requester')
    const capabilities = await page.executeJavaScript(`(async () => {
      const registration = await navigator.serviceWorker.register('/sw.js')
      return {
        notification: typeof Notification,
        workerNotification: typeof registration.showNotification,
        pushManager: typeof registration.pushManager,
        subscription: typeof registration.pushManager?.subscribe
      }
    })()`)
    const observe = async () => Promise.all([page, other].map((wc) => wc.executeJavaScript('({permission: Notification.permission, state: permissionStatus.state, changes: changes.slice()})')))
    const samples = {}
    const verify = async (key, expected, changes) => {
      await wait(200)
      samples[key] = await observe()
      checks[key] = samples[key].every((x) => x.permission === expected && x.state === (expected === 'default' ? 'prompt' : expected) && x.changes.join() === changes)
    }
    const request = async (label, expected) => {
      await page.executeJavaScript(`(() => {
        window.answers = []
        Notification.requestPermission(answer => answers.push('callback ' + answer))
          .then(answer => answers.push('promise ' + answer), error => answers.push(error.name))
      })()`, true)
      if (label !== 'Allow') await wait(500)
      const overlay = view('overlay')
      if (label === 'Allow') {
        const deadline = Date.now() + 5000
        while (!await overlay.executeJavaScript(`[...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].some(b => b.innerText.trim() === 'Allow')`)) {
          if (Date.now() >= deadline) throw Error('Timed out waiting for notification approval')
          await wait(50)
        }
      }
      if (dir && label === 'Dismiss') req('node:fs').writeFileSync(req('node:path').join(dir, 'notifications.png'), await require('./capture-view.cjs')(overlay))
      checks['prompt' + label] = await overlay.executeJavaScript(`(() => {
        const label = ${JSON.stringify(label)}
        const buttons = [...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')]
        if (label === 'Dismiss') {
          const outside = document.elementFromPoint(innerWidth - 15, innerHeight - 15)
          outside?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
          return !!outside && buttons.some(b => b.innerText.trim() === 'Not Now')
        }
        const button = buttons.find(b => b.innerText.trim() === label)
        button?.click()
        return !!button
      })()`)
      await wait(450)
      samples['answers' + label] = await page.executeJavaScript('answers.slice()')
      checks['answers' + label] = samples['answers' + label].join() === 'callback ' + expected + ',promise ' + expected
    }
    const reset = () => invoke('site.setPermission', { tabId, permission: 'notifications', setting: 'ask' })
    await verify('initial', 'default', '')
    await request('Dismiss', 'default')
    await verify('dismissed', 'default', '')
    await request('Not Now', 'denied')
    await verify('blocked', 'denied', 'denied')
    // Blink rejects these synchronously before scheduling a display. The main-process JS mock cannot intercept native website delivery.
    if (!checks.blocked || page.getURL() !== url + 'requester') throw Error('Expected blocked loopback requester')
    samples.constructorErrors = await page.executeJavaScript(`(() => {
      if (Notification.permission !== 'denied' || permissionStatus.state !== 'denied') throw Error('Expected denied notification permission')
      const invalid = {
        actions: { actions: [{ action: 'open', title: 'Open' }] },
        missingTag: { renotify: true, tag: '' },
        silentVibration: { silent: true, vibrate: [1] },
        uncloneableData: { data: () => {} }
      }
      return Object.fromEntries(Object.entries(invalid).map(([key, options]) => {
        try {
          new Notification('Invalid options', options)
        } catch (error) {
          return [key, error.name]
        }
        throw Error('Unexpectedly accepted ' + key)
      }))
    })()`)
    const rejected = samples.constructorErrors
    checks.rejectForegroundActions = rejected.actions === 'TypeError'
    checks.rejectRenotifyWithoutTag = rejected.missingTag === 'TypeError'
    checks.rejectSilentVibration = rejected.silentVibration === 'TypeError'
    checks.rejectUncloneableData = rejected.uncloneableData === 'DataCloneError'
    await verify('blockedAfterConstructors', 'denied', 'denied')
    await reset()
    await verify('reset', 'default', 'denied,prompt')
    await request('Allow', 'granted')
    await verify('granted', 'granted', 'denied,prompt,granted')
    const permitted = samples.granted[0].permission === 'granted'
    checks.callbackFailure = permitted && await page.executeJavaScript(`(async () => {
      let reported = false
      const onError = e => {
        if (e.error?.message === 'legacy callback') {
          reported = true
          e.preventDefault()
        }
      }
      window.addEventListener('error', onError)
      try {
        const answer = await Notification.requestPermission(() => { throw Error('legacy callback') })
        return reported && answer === 'granted'
      } catch {
        return false
      } finally {
        window.removeEventListener('error', onError)
      }
    })()`, true)
    checks.noCallback = permitted && await page.executeJavaScript('Notification.requestPermission().then(x => x === "granted")', true)
    await reset()
    await verify('revoked', 'default', 'denied,prompt,granted,prompt')
    return { checks, failed: Object.keys(checks).filter((key) => !checks[key]), capabilities, samples }
  } finally {
    server.close()
  }
}
