// Guarded development runner only. A local MV3 extension, its worker and two loopback origins.
module.exports = async (req, dir) => {
  const { app, BaseWindow, dialog, ipcMain, webContents } = req('electron')
  const fs = req('node:fs')
  const { join } = req('node:path')
  const { createHash, generateKeyPairSync } = req('node:crypto')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') ||
      !process.env.OA_TEST_WINDOW || fs.realpathSync(app.getPath('userData')) !== fs.realpathSync(join(dir, 'profile'))) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const window = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start in a fresh profile')
  const profileId = initial.profiles[0].id
  const checks = {}
  const results = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (name, fn) => {
    for (let i = 0; i < 200; i++) {
      const result = await fn()
      if (result) return result
      await wait(60)
    }
    throw Error('Timeout waiting for ' + name)
  }
  const open = async url => {
    const key = await act('tab.new', { url })
    const wc = await until(url, async () => {
      const wc = webContents.fromId((await state()).tabs[key]?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getURL().startsWith(url) && wc
    })
    return { wc, key }
  }
  const { wc: manager, key: managerKey } = await open('openarc://extensions')
  const ses = manager.session
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' })
  const id = createHash('sha256').update(key).digest('hex').slice(0, 32).replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)))
  const folder = join(app.getPath('userData'), 'Profiles', profileId, 'Extensions', id, '1_0')
  const extURL = 'chrome-extension://' + id + '/'
  const scope = 'http://127.0.0.1/*'
  const request = JSON.stringify({ origins: [scope] })
  const script = { id: 'fixture', matches: [scope], js: ['policy.js'], runAt: 'document_end' }
  const manifest = {
    manifest_version: 3, name: 'Site permission fixture', version: '1', key: key.toString('base64'),
    permissions: ['activeTab', 'scripting'], optional_host_permissions: [scope], action: {},
    background: { service_worker: 'worker.js' }
  }
  fs.mkdirSync(folder, { recursive: true })
  const store = (name, value) => fs.writeFileSync(join(folder, name), JSON.stringify(value))
  store('openarc-published-manifest.json', manifest)
  store('manifest.json', { ...manifest, host_permissions: ['<all_urls>', scope], optional_host_permissions: [] })
  fs.writeFileSync(join(folder, 'page.html'), '<title>Site permission fixture</title>')
  fs.writeFileSync(join(folder, 'policy.js'), `
    (() => {
      document.addEventListener('fixture-start', event => event.preventDefault(), { once: true })
      const mark = async () => {
        const data = document.documentElement.dataset
        data.registered = 'yes'
        data.runs = String(Number(data.runs || 0) + 1)
        try {
          const token = crypto.randomUUID()
          const runtime = chrome.runtime
          globalThis.fixtureRuntime = { token, runtime }
          const receive = (request, sender, reply) => {
            if (!request?.toScript) return
            data.incoming = String(Number(data.incoming || 0) + 1)
            const answer = { token, id: sender.id, url: sender.url, origin: sender.origin, via: request.toScript }
            if (request.toScript === 'page') return void reply(answer)
            Promise.resolve().then(() => reply(answer))
            return true
          }
          runtime.onMessage.addListener(receive)
          document.addEventListener('fixture-unlisten', () => {
            runtime.onMessage.removeListener(receive)
            data.removed = String(!runtime.onMessage.hasListener(receive) && !runtime.onMessage.hasListeners())
          }, { once: true })
          document.addEventListener('fixture-retry', async () => {
            const request = { echo: 'retired', token }
            try {
              const blocked = await runtime.sendMessage(request).then(() => false, () => true)
              const callback = await new Promise(resolve => runtime.sendMessage(request, reply => resolve(reply === undefined && !!runtime.lastError?.message)))
              data.retry = blocked && callback && !runtime.lastError ? 'denied' : 'unexpected reply'
            } catch {
              data.retry = 'unexpected exception'
            }
          }, { once: true })
          const manifest = runtime.getManifest()
          const [callback, deferred] = await Promise.all([
            new Promise((resolve, reject) => runtime.sendMessage({ echo: 'callback', token }, reply => {
              const error = runtime.lastError
              if (error) reject(Error(error.message))
              else resolve(reply)
            })),
            runtime.sendMessage({ echo: 'deferred', token })
          ])
          data.messages = JSON.stringify({
            token, id: runtime.id, version: manifest.version, hosts: manifest.host_permissions,
            optional: manifest.optional_host_permissions, script: manifest.content_scripts?.[0]?.js[0], callback, deferred
          })
        } catch (error) {
          data.messages = JSON.stringify({ error: String(error) })
        }
      }
      if (document.documentElement) mark()
      else document.addEventListener('DOMContentLoaded', mark, { once: true })
    })()
  `)
  fs.writeFileSync(join(folder, 'worker.js'), `
    const deliveries = new Map()
    chrome.runtime.onMessage.addListener((request, sender, reply) => {
      if (request.ping) return void reply('ready')
      if (request.toTab) {
        chrome.tabs.sendMessage(request.toTab, { toScript: 'worker' }, { frameId: 0 }).then(reply, error => reply({ error: error.message }))
        return true
      }
      if (request.tally) return void reply(deliveries.get(request.tally) || {})
      if (request.echo) {
        const { echo, token } = request
        const counts = deliveries.get(token) || {}
        counts[echo] = (counts[echo] || 0) + 1
        deliveries.set(token, counts)
        const answer = {
          echo, token, receiver: chrome.runtime.id, id: sender.id, tab: sender.tab?.id,
          frame: sender.frameId, url: sender.url, origin: sender.origin
        }
        if (echo !== 'deferred') return void reply(answer)
        setTimeout(() => reply(answer), 0)
        return true
      }
      if (request.storageAccess) {
        chrome.storage.sync.setAccessLevel({ accessLevel: request.storageAccess }).then(() => reply(true), e => reply(e.message))
        return true
      }
      const work = request.url ? fetch(request.url).then(r => r.text()) :
        request.script ? chrome.scripting.registerContentScripts([request.script]).then(() => 'registered') :
        chrome.scripting.executeScript({ target: { tabId: request.tabId }, func: () => location.hostname }).then(rows => rows[0].result)
      work.then(reply, () => reply('denied'))
      return true
    })
  `)
  fs.writeFileSync(join(folder, 'storage.js'), `
    const heard = []
    chrome.storage.sync.onChanged.addListener((...args) => heard.push([args.length, args[0].value?.newValue]))
    chrome.runtime.onMessage.addListener((request, sender, reply) => {
      if (!request.storageProbe) return
      const read = area => area.get('value').then(data => data.value ?? null, e => e.message)
      Promise.all([
        read(chrome.storage.sync), read(chrome.storage.managed),
        chrome.storage.sync.setAccessLevel({ accessLevel: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }).then(() => true, e => e.message)
      ]).then(([sync, managed, change]) => reply({ sync, managed, change, heard }))
      return true
    })
  `)
  let other
  let held
  let slow
  let parsing = false
  const server = req('node:http').createServer((request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    if (request.url === '/redirect') {
      response.writeHead(302, { Location: other + '/private' })
      return response.end()
    }
    if (request.url === '/public') response.setHeader('Access-Control-Allow-Origin', '*')
    if (request.url === '/parsing') parsing = true
    if (request.url === '/held') {
      held = response
      return
    }
    if (request.url.startsWith('/site')) {
      response.setHeader('Content-Type', 'text/html')
      response.write('<!doctype html><title>Loopback site</title><body>Fixture')
      if (request.url.startsWith('/site-policy')) response.write('<script>document.documentElement.dataset.early = String(!document.dispatchEvent(new Event("fixture-start", { cancelable: true })))</script>')
      if (request.url === '/site-slow') {
        slow = response
        response.write('<script>fetch("/parsing")</script>')
        return
      }
      return response.end('</body>')
    }
    response.end('fixture reply')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  other = 'http://localhost:' + server.address().port
  let probe
  const run = code => probe.wc.executeJavaScript(code)
  const message = data => run('chrome.runtime.sendMessage(' + JSON.stringify(data) + ')')
  const startPage = async () => {
    probe = await open(extURL + 'page.html')
    await until('fixture worker', async () => await message({ ping: true }).catch(() => null) === 'ready')
  }
  const read = url => run('fetch(' + JSON.stringify(url) + ').then(r => r.text()).catch(() => "denied")')
  const pair = async (label, url, expected) => {
    const outcome = await Promise.all([read(url), message({ url })])
    results[label] = outcome
    checks[label] = outcome.every(value => value === expected)
  }
  const inject = wc => run('chrome.scripting.executeScript({target:{tabId:' + wc.id + '},func:()=>location.hostname}).then(rows=>rows[0].result,()=>"denied")')
  const registered = wc => wc.executeJavaScript('document.documentElement.dataset.registered === "yes"')
  const noTabReceiver = async (wc, options = {}) => {
    const denied = await run(`chrome.tabs.sendMessage(${wc.id}, { toScript: 'page' }, ${JSON.stringify(options)}).then(() => false, () => true)`)
    return denied && await wc.executeJavaScript('document.documentElement.dataset.incoming === "2"')
  }
  const checkMessages = async (label, wc, kind, injectAgain = false) => {
    const raw = await until(label, () => wc.executeJavaScript('document.documentElement.dataset.messages'))
    const report = results[label] = JSON.parse(raw)
    const { token } = report
    const valid = (reply, echo) => reply?.echo === echo && reply.token === token && reply.receiver === id && reply.id === id &&
      (kind === 'native' || (reply.tab === wc.id && reply.frame === 0 && reply.url === wc.getURL() && reply.origin === new URL(wc.getURL()).origin))
    checks[label] = !!token && report.id === id && valid(report.callback, 'callback') && valid(report.deferred, 'deferred')
    if (!token) return
    if (kind !== 'native') checks[label + 'Manifest'] = kind === 'optional'
      ? report.version === '1' && report.optional?.[0] === scope
      : report.version === '3' && report.hosts?.[0] === 'http://*/*' && report.script === 'policy.js'
    if (injectAgain) {
      // The registration and executeScript enter through different preloads, but share an isolated world.
      report.injected = await run(`chrome.scripting.executeScript({
        target: { tabId: ${wc.id} }, world: 'ISOLATED',
        func: () => {
          const previous = globalThis.fixtureRuntime
          if (previous?.runtime !== chrome.runtime) return 'replaced'
          return chrome.runtime.sendMessage(chrome.runtime.id, { echo: 'injected', token: previous.token })
        }
      }).then(rows => rows[0].result, e => e.message)`)
      checks[label + 'Injected'] = valid(report.injected, 'injected')
    }
    const counts = report.counts = await message({ tally: token })
    checks[label + 'Once'] = counts.callback === 1 && counts.deferred === 1 && (!injectAgain || counts.injected === 1)
    const page = report.page = await run(`new Promise(resolve => chrome.tabs.sendMessage(${wc.id}, { toScript: 'page' }, reply => {
      const error = chrome.runtime.lastError
      resolve(error ? { error: error.message } : reply)
    }))`)
    const worker = report.worker = await message({ toTab: wc.id })
    const received = (answer, via) => answer?.token === token && answer.id === id && answer.via === via &&
      (kind === 'native' || (answer.origin === extURL.slice(0, -1) && answer.url === extURL + (via === 'page' ? 'page.html' : 'worker.js')))
    checks[label + 'ToTab'] = received(page, 'page') && received(worker, 'worker') && await wc.executeJavaScript('document.documentElement.dataset.incoming === "2"')
    return token
  }
  const retired = async (wc, token) => {
    if (!token) return false
    await wc.executeJavaScript('document.dispatchEvent(new Event("fixture-retry"))')
    const status = await until('retired runtime', () => wc.executeJavaScript('document.documentElement.dataset.retry'))
    return status === 'denied' && !(await message({ tally: token })).retired && await noTabReceiver(wc)
  }
  const approve = async () => {
    await act('tab.activate', { tabId: probe.key })
    const show = dialog.showMessageBox
    const focus = window.isFocused
    try {
      window.isFocused = () => true
      dialog.showMessageBox = async (parent, opts) => {
        const allowed = parent === window && opts.message.includes(manifest.name) && opts.detail.includes('127.0.0.1') && opts.cancelId === 1
        return { response: allowed ? 0 : 1, checkboxChecked: false }
      }
      if (dialog.showMessageBox === show) throw Error('Cannot isolate extension consent')
      ipcMain.emit('openarc-user-gesture', { sender: probe.wc, senderFrame: probe.wc.mainFrame })
      return await run('chrome.permissions.request(' + request + ')')
    } finally {
      dialog.showMessageBox = show
      window.isFocused = focus
    }
  }
  const toggle = enabled => invoke(manager, 'extension.toggle', { profileId, id, enabled })
  try {
    const extension = await ses.extensions.loadExtension(folder)
    checks.narrowedNativeManifest = extension.id === id && !extension.manifest.host_permissions?.length
    checks.repairedOnDisk = !JSON.parse(fs.readFileSync(join(folder, 'manifest.json'))).host_permissions?.length
    await startPage()
    checks.published = await run('chrome.runtime.getManifest().optional_host_permissions[0] === ' + JSON.stringify(scope))
    await pair('noGrant', base + '/private', 'denied')
    await pair('ordinaryCors', base + '/public', 'fixture reply')
    checks.earlyRegistration = await message({ script }) === 'denied'
    const current = await open(base + '/site')
    checks.noInjection = await inject(current.wc) === 'denied'
    await act('extension.activate', { tabId: current.key, extensionId: id, anchor: { x: 10, y: 10, width: 12, height: 12 } })
    checks.temporary = await inject(current.wc) === '127.0.0.1' && await message({ tabId: current.wc.id }) === '127.0.0.1'
    const sibling = await open(base + '/site-sibling')
    checks.sameOriginSibling = await inject(sibling.wc) === 'denied'
    checks.temporaryRegistration = await message({ script }) === 'denied'
    await pair('noBackgroundPrivilegeFromClick', base + '/private', 'denied')
    await current.wc.loadURL(other + '/site-away')
    await current.wc.loadURL(base + '/site-back')
    checks.lostAfterCommit = await inject(current.wc) === 'denied'
    checks.approved = await approve()
    await pair('granted', base + '/private', 'fixture reply')
    await pair('crossOriginRedirect', base + '/redirect', 'denied')
    checks.grantedInjection = await inject(sibling.wc) === '127.0.0.1'
    checks.register = await message({ script }) === 'registered'
    checks.noWiderUpdate = await run(`browser.scripting.updateContentScripts([{ id: 'fixture', matches: ['<all_urls>'] }]).then(() => false, () => true)`)
    const granted = await open(base + '/site-granted')
    checks.registered = await registered(granted.wc)
    await checkMessages('registeredMessages', granted.wc, 'optional', true)
    await granted.wc.executeJavaScript('document.dispatchEvent(new Event("fixture-unlisten"))')
    checks.removedTabListener = await granted.wc.executeJavaScript('document.documentElement.dataset.removed === "true"') && await noTabReceiver(granted.wc)
    checks.otherOrigin = !await registered((await open(other + '/site-denied')).wc)
    await toggle(false)
    checks.disabled = !ses.extensions.getExtension(id) && !await registered((await open(base + '/site-disabled')).wc)
    await toggle(true)
    await startPage()
    await pair('resumed', base + '/private', 'fixture reply')
    const resumed = await open(base + '/site-resumed')
    checks.restored = await registered(resumed.wc)
    const resumedToken = await checkMessages('resumedMessages', resumed.wc, 'optional')
    const navigating = sibling.wc.loadURL(base + '/site-slow')
    await until('pending registration', () => slow && parsing)
    const waiting = read(base + '/held')
    await until('pending response', () => held)
    checks.revoked = await run('chrome.permissions.remove(' + request + ')')
    held.end('fixture reply')
    slow.end('</body>')
    await navigating
    checks.pendingRead = await waiting === 'denied'
    checks.pendingScript = !await registered(sibling.wc)
    checks.registrationsRemoved = await run('browser.scripting.getRegisteredContentScripts().then(list => list.length === 0)')
    await pair('revokedRead', base + '/private', 'denied')
    checks.revokedInjection = await inject(sibling.wc) === 'denied'
    checks.revokedMessages = await retired(resumed.wc, resumedToken)
    await toggle(false)
    const next = {
      ...manifest, version: '2', host_permissions: ['http://localhost/*'], optional_host_permissions: [],
      permissions: [...manifest.permissions, 'storage'],
      content_scripts: [{ matches: ['http://localhost/site-storage'], js: ['storage.js'], run_at: 'document_start' }]
    }
    store('openarc-published-manifest.json', next)
    store('manifest.json', next)
    await toggle(true)
    await startPage()
    await pair('requiredHost', other + '/private', 'fixture reply')
    await pair('retiredHost', base + '/private', 'denied')
    checks.upgrade = !await registered((await open(base + '/site-updated')).wc)
    await run('chrome.storage.sync.set({value:"initial"})')
    const storage = await open(other + '/site-storage')
    const inspect = () => run('chrome.tabs.sendMessage(' + storage.wc.id + ', {storageProbe:true})')
    const before = results.sharedStorage = await inspect()
    checks.sharedStorage = before.sync === 'initial' && before.managed === null && before.change === 'Context cannot set the storage access level'
    checks.workerRestriction = await message({ storageAccess: 'TRUSTED_CONTEXTS' }) === true
    await run('browser.storage.managed.setAccessLevel({accessLevel:"TRUSTED_CONTEXTS"})')
    await run('chrome.storage.sync.set({value:"hidden"})')
    const denied = results.restrictedStorage = await inspect()
    const refusal = 'Access to storage is not allowed from this context.'
    checks.restrictedStorage = denied.sync === refusal && denied.managed === refusal && denied.change === refusal && !denied.heard.length
    checks.trustedStorage = await run('chrome.storage.sync.get("value").then(data=>data.value)') === 'hidden'
    checks.workerReshare = await message({ storageAccess: 'TRUSTED_AND_UNTRUSTED_CONTEXTS' }) === true
    await run('chrome.storage.sync.set({value:"visible"})')
    const again = results.resharedStorage = await until('content script storage event', async () => {
      const result = await inspect()
      return result.heard.length && result
    })
    checks.resharedStorage = again.sync === 'visible' && again.managed === refusal && JSON.stringify(again.heard) === '[[1,"visible"]]'

    // Withheld native privileges, without an explicit activeTab permission.
    await toggle(false)
    const broad = {
      ...manifest, version: '3', permissions: ['scripting'], host_permissions: ['http://*/*'], optional_host_permissions: [],
      content_scripts: [{ matches: ['http://*/site-policy*'], js: ['policy.js'], run_at: 'document_start' }]
    }
    store('openarc-published-manifest.json', broad)
    store('manifest.json', broad)
    await toggle(true)
    const details = () => invoke(manager, 'extension.details', { profileId, id })
    const control = code => manager.executeJavaScript(code)
    const selector = 'dialog[open] select[aria-label="Site access"]'
    const visible = mode => control(`(() => {
      const select = document.querySelector('${selector}')
      return !!select && !select.closest('fieldset').disabled && select.value === '${mode}'
    })()`)
    const choose = async (mode, sites = []) => {
      await act('tab.activate', { tabId: managerKey })
      const previous = (await details()).siteAccess
      if (!previous) throw Error('Missing site access for ' + JSON.stringify({
        folder, path: ses.extensions.getExtension(id)?.path, entry: (await state()).extensions[profileId]?.find(entry => entry.id === id), details: await details()
      }))
      await until('site access details', () => control(`(() => {
        const card = document.querySelector('article h2[title="Site permission fixture"]')?.closest('article')
        const button = card && [...card.querySelectorAll('button')].find(b => b.textContent === 'Details')
        if (!button || button.disabled) return false
        button.click()
        return true
      })()`))
      await until('site access select', () => visible(previous.mode)).catch(async error => {
        throw Error(error.message + ' for ' + previous.mode + ' in ' + await control('document.querySelector("dialog[open]")?.innerText ?? document.body.innerText'))
      })
      await control(`(() => {
        const select = document.querySelector('${selector}')
        select.value = '${mode}'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      if (sites.length) {
        await until('specific site form', () => control('!!document.querySelector(\'dialog[open] input[aria-label="Site to allow"]\')'))
        await control(`(() => {
          const input = document.querySelector('dialog[open] input[aria-label="Site to allow"]')
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(sites[0])})
          input.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
        await until('add specific site', () => control(`(() => {
          const add = document.querySelector('dialog[open] button[type=submit]')
          if (!add || add.disabled) return false
          add.click()
          return true
        })()`))
      }
      await until('access updated to ' + mode, async () => {
        const access = (await details()).siteAccess
        return access?.mode === mode && JSON.stringify(access.sites) === JSON.stringify(sites) && await visible(mode)
      })
      if (sites.length) {
        await until('allowed site in details', () => control(`document.querySelector('dialog[open] fieldset')?.innerText.includes(${JSON.stringify(sites[0])})`))
        await control('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))')
        checks.specificDetails = await visible(mode)
        fs.writeFileSync(join(dir, 'extension-site-access.png'), await require('./capture-view.cjs')(manager))
      }
      await control(`new Promise(resolve => {
        const dialog = document.querySelector('dialog[open]')
        dialog.addEventListener('close', () => resolve(true), { once: true })
        dialog.close()
      })`)
      await startPage()
    }
    await choose('click')
    const native = () => ses.extensions.getExtension(id).manifest
    checks.withheldNative = !native().host_permissions?.length && !native().content_scripts?.length
    checks.originalManifest = await run('chrome.runtime.getManifest().host_permissions[0] === "http://*/*"')
    checks.withheldSet = await run('chrome.permissions.getAll().then(p => !p.origins.length && p.permissions.includes("scripting"))')
    await pair('withheldHost', base + '/private', 'denied')
    const clicked = await open(base + '/site-policy-click')
    checks.withheldPage = !await registered(clicked.wc) && await inject(clicked.wc) === 'denied'
    await act('extension.activate', { tabId: clicked.key, extensionId: id, anchor: { x: 10, y: 10, width: 12, height: 12 } })
    checks.clickedScript = await until('clicked script', () => registered(clicked.wc))
    checks.clickedTab = await inject(clicked.wc) === '127.0.0.1'
    checks.clickedMain = await run(`chrome.scripting.executeScript({
      target: { tabId: ${clicked.wc.id} }, world: 'MAIN',
      func: () => !globalThis.fixtureRuntime && !globalThis.chrome?.runtime?.id && typeof globalThis.chrome?.runtime?.sendMessage !== 'function'
    }).then(rows => rows[0].result, () => false)`)
    const firstToken = await checkMessages('clickedMessages', clicked.wc, 'click')
    checks.clickedFrameFilter = await noTabReceiver(clicked.wc, { frameId: 1234567 })
    const runs = () => clicked.wc.executeJavaScript('(({ runs, early }) => ({ runs, early }))(document.documentElement.dataset)')
    await clicked.wc.loadURL(base + '/site-policy-click')
    const reloaded = results.clickedReload = await runs()
    checks.clickedReload = reloaded.runs === '1' && reloaded.early === 'true'
    await act('extension.activate', { tabId: clicked.key, extensionId: id, anchor: { x: 10, y: 10, width: 12, height: 12 } })
    const reloadToken = await checkMessages('reloadedMessages', clicked.wc, 'click', true)
    checks.clickedOnce = !!reloadToken && reloadToken !== firstToken && await inject(clicked.wc) === '127.0.0.1' && (await runs()).runs === '1'
    await clicked.wc.loadURL(base + '/site-no-policy')
    checks.clickedPath = !await registered(clicked.wc)
    await clicked.wc.loadURL(base + '/site-policy-next')
    const nextPage = results.clickedNextPage = await runs()
    checks.clickedNextPage = nextPage.runs === '1' && nextPage.early === 'true'
    await checkMessages('nextPageMessages', clicked.wc, 'click')
    await pair('clickedNoBackground', base + '/private', 'denied')
    const nearby = await open(base + '/site-policy-another')
    checks.clickedSibling = !await registered(nearby.wc) && await inject(nearby.wc) === 'denied'
    await clicked.wc.loadURL(other + '/site-policy-away')
    checks.clickedAway = !await registered(clicked.wc) && await inject(clicked.wc) === 'denied'
    await clicked.wc.loadURL(base + '/site-policy-back')
    checks.clickedExpired = !await registered(clicked.wc) && await inject(clicked.wc) === 'denied'
    await act('extension.activate', { tabId: nearby.key, extensionId: id, anchor: { x: 10, y: 10, width: 12, height: 12 } })
    const nearbyToken = await checkMessages('nearbyMessages', nearby.wc, 'click')
    await choose('specific', ['http://localhost'])
    checks.retiredClickMessages = await retired(nearby.wc, nearbyToken)
    await pair('specificAllowed', other + '/private', 'fixture reply')
    await pair('specificDenied', base + '/private', 'denied')
    checks.specificSet = await run('chrome.permissions.contains({origins:["http://localhost/*"]})') && !await run('chrome.permissions.contains({origins:["http://*/*"]})')
    const allowed = await open(other + '/site-policy-allowed')
    await checkMessages('specificMessages', allowed.wc, 'native')
    checks.specificScript = await registered(allowed.wc) && !await registered((await open(base + '/site-policy-blocked')).wc)
    await choose('all')
    await pair('automaticRestored', base + '/private', 'fixture reply')
    await toggle(false)
    await toggle(true)
    await startPage()
    const restored = await open(base + '/site-policy-restored')
    checks.originalRestored = native().host_permissions?.includes('http://*/*') && await registered(restored.wc)
    await checkMessages('nativeMessages', restored.wc, 'native')
    return { checks, results, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (held && !held.writableEnded) held.end()
    if (slow && !slow.writableEnded) slow.end()
    if (ses.extensions.getExtension(id)) ses.extensions.removeExtension(id)
    server.closeAllConnections()
    server.close()
  }
}
