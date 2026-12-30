// Synthetic merchant and empty payment method. Never opens a payment sheet or contacts a provider.
module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires a fresh profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 100; i++) {
      const found = await test()
      if (found) return found
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const posted = []
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/wallet/sw.js') {
      response.writeHead(200, { 'Content-Type': 'application/javascript' })
      return response.end(`
        self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))
        self.addEventListener('canmakepayment', event => event.respondWith(Promise.resolve(false)))
      `)
    }
    if (request.url === '/method') {
      response.writeHead(200, { Link: '</manifest>; rel="payment-method-manifest"' })
      return response.end()
    }
    if (request.url === '/manifest') {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      return response.end('{"default_applications":[],"supported_origins":[]}')
    }
    if (request.url === '/form' && request.method === 'POST') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      return request.on('end', () => {
        posted.push(body)
        response.writeHead(200, { 'Content-Type': 'text/html' })
        response.end('<!doctype html><title>Form received</title>')
      })
    }
    if (request.url !== '/') return response.writeHead(404).end()
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self';script-src 'self' 'unsafe-inline';form-action 'self'" })
    response.end(`<!doctype html>
      <title>Payment method test</title>
      <form method="post" action="/form">
        <input type="hidden" name="fixture" value="ordinary">
        <button>Continue</button>
      </form>
      <iframe srcdoc="<p>Same origin</p>"></iframe>
      <script>
        if (window.PaymentRequest) {
          document.querySelector('form').onsubmit = async event => {
            event.preventDefault()
            try {
              const request = new PaymentRequest([{ supportedMethods: location.origin + '/method' }], {
                total: { label: 'Test', amount: { currency: 'USD', value: '0.00' } }
              })
              if (!await request.canMakePayment()) event.target.submit()
              else document.title = 'Unexpected method'
            } catch (error) {
              document.title = error.name
            }
          }
        }
      </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  try {
    const id = await invoke('tab.new', { url })
    const page = await until(async () => webContents.fromId((await invoke('state.get')).tabs[id]?.webContentsId ?? -1), 'tab')
    await until(() => page.getURL() === url && !page.isLoading(), 'merchant')
    const sample = await page.executeJavaScript(`(async () => {
      const reg = await navigator.serviceWorker.register('/wallet/sw.js')
      try {
        if (reg.active?.state !== 'activated') {
          const worker = reg.installing || reg.waiting || reg.active
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(Error('Worker activation timed out')), 5000)
            worker.onstatechange = () => {
              if (worker.state !== 'activated') return
              clearTimeout(timer)
              resolve()
            }
          })
        }
        const manager = reg.paymentManager
        if (manager) manager.userHint = 'Test'
        return {
          main: 'PaymentRequest' in window,
          child: 'PaymentRequest' in frames[0],
          response: 'PaymentResponse' in window,
          webAuthn: typeof PublicKeyCredential,
          worker: reg.active?.state,
          delegations: manager?.userHint === 'Test' && await manager.enableDelegations(['payerName']),
          handler: (await navigator.permissions.query({ name: 'payment-handler' })).state
        }
      } finally {
        await reg.unregister()
      }
    })()`)
    const policy = async setting => {
      await invoke('site.setPermission', { tabId: id, permission: 'payment-handler', setting })
      return page.executeJavaScript('navigator.permissions.query({ name: "payment-handler" }).then(status => status.state)')
    }
    const denied = await policy('block')
    const reset = await policy('ask')
    await page.executeJavaScript('document.querySelector("button").click()', true)
    await until(() => !page.isLoading() && page.getTitle() !== 'Payment method test', 'checkout result')
    sample.result = page.getTitle()
    const checks = {
      fallback: !sample.main && !sample.child && !sample.response,
      regularForm: page.getURL() === url + 'form' && sample.result === 'Form received' && posted.length === 1 && posted[0] === 'fixture=ordinary',
      discovery: sample.handler === 'granted' && denied === 'denied' && reset === 'granted',
      serviceWorker: sample.worker === 'activated',
      handlerMetadata: sample.delegations === true,
      webAuthn: sample.webAuthn === 'function'
    }
    return { checks, sample, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
