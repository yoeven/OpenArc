// Same secure embed on two unrelated sites, served entirely by the isolated debugger.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || !app.commandLine.hasSwitch('use-mock-keychain') || !process.env.OA_TEST_WINDOW) throw Error('Isolated Electron only')
  const view = name => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name))
  const invoke = (...args) => view('shell').executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ui = script => view('overlay').executeJavaScript(script)
  const until = async (fn, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await fn()
      if (result) return result
      await new Promise(resolve => setTimeout(resolve, 60))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const server = req('node:http').createServer((_q, r) => r.end('Fixture'))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port
  const embed = 'https://embedded.invalid'
  const first = 'https://one.invalid'
  const second = 'https://two.invalid'
  const same = 'https://www.embedded.invalid'
  const checks = {}
  const results = {}
  let page
  let originalMode
  try {
    originalMode = (await invoke('state.get')).settings.thirdPartyCookies
    if (!['incognito', 'allow'].includes(originalMode)) throw Error('Requires default cookie settings')
    const mode = thirdPartyCookies => invoke('settings.update', { thirdPartyCookies })
    const entries = () => invoke('browser.permissions')
    const pair = parent => 'storage-access:' + parent
    const saved = async parent => (await entries()).find(p => p.origin === embed && p.permission === pair(parent))?.setting
    const id = await invoke('tab.new', { url })
    page = await until(async () => webContents.fromId((await invoke('state.get')).tabs[id].webContentsId), 'tab')
    await until(() => page.getURL().startsWith(url) && !page.isLoading(), 'ready')
    await ui('window.openarc.on("overlay", value => { window.promptNow = value?.permission ?? null }); true')
    page.debugger.attach()
    page.debugger.on('message', (_, method, params) => {
      if (method !== 'Fetch.requestPaused') return
      const { origin, pathname } = new URL(params.request.url)
      const content = `
        <style>body{margin:0}button{width:200px;height:54px}iframe{display:block;border:0;width:320px;height:120px}</style>
        <button>${origin === embed ? 'Continue' : 'Parent button'}</button>
        <script>
          function ask() {
            window.verdict = null
            document.requestStorageAccess().then(() => window.verdict = 'ok', e => window.verdict = e.name)
          }
          document.querySelector('button').onclick = event => {
            window.press = { trusted: event.isTrusted, active: navigator.userActivation.isActive }
            if (window !== top) ask()
          }
          if (window !== top && location.pathname === '/auto') ask()
        </script>
        ${origin === embed ? '' : '<iframe src="' + embed + pathname + '"></iframe>'}`
      void page.debugger.sendCommand('Fetch.fulfillRequest', {
        requestId: params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'text/html' }, { name: 'Cache-Control', value: 'no-store' }],
        body: Buffer.from('<!doctype html><title>Storage access</title>' + content).toString('base64')
      }).catch(() => page.stop())
    })
    await page.debugger.sendCommand('Fetch.enable', { patterns: [first, second, same, embed].map(origin => ({ urlPattern: origin + '/*' })) })
    const visit = async (host, auto = false) => {
      const path = auto ? '/auto' : '/content'
      await page.loadURL(host + path)
      return until(() => page.mainFrame.frames.find(f => f.url === embed + path), 'embedded document')
    }
    const click = async target => {
      const top = target === page.mainFrame
      const offset = top ? 0 : await page.executeJavaScript('document.querySelector("iframe").getBoundingClientRect().top')
      const press = await until(async () => {
        const received = await target.executeJavaScript('window.press')
        if (received) return received
        for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
          await page.debugger.sendCommand('Input.dispatchMouseEvent', { type, x: 32, y: offset + 24, button: 'left', clickCount: 1 })
        }
      }, top ? 'top-level button' : 'iframe button')
      if (!press.trusted || !press.active) throw Error('Expected a trusted click with transient activation')
    }
    const answer = async (target, label, choice, image) => {
      const prompt = await until(async () => await target.executeJavaScript('window.verdict') || await ui('window.promptNow'), label)
      if (prompt.requestId) {
        if (!choice) throw Error('Unexpected permission prompt during ' + label)
        const parent = page.mainFrame.origin
        if (prompt.origin !== embed || prompt.storageParent !== parent) throw Error('Wrong permission scope during ' + label)
        const card = 'document.querySelector(\'[aria-labelledby="site-request"]:not([inert])\')'
        await until(() => ui(JSON.stringify([embed, parent]) + '.every(text => ' + card + '?.innerText.includes(text))'), label + ' visible origins')
        // Approval is deliberately disabled during the first 600 ms of a site request.
        const buttons = '[...' + card + '.querySelectorAll("button:enabled")]'
        await until(() => ui(buttons + '.map(b => b.innerText.trim()).join("|") === "Not Now|Allow"'), label + ' enabled choices')
        if (image && dir) req('node:fs').writeFileSync(dir + '/' + image + '.png', await require('./capture-view.cjs')(view('overlay')))
        await ui(buttons + '.find(b => b.innerText.trim() === ' + JSON.stringify(choice) + ').click()')
        await until(() => ui('!window.promptNow'), 'dismissal')
      }
      const verdict = await until(() => target.executeJavaScript('window.verdict'), label + ' result')
      return { prompt: prompt.permission, origin: prompt.origin, verdict }
    }
    const request = async (target, label, choice, image) => {
      await click(target)
      return answer(target, label, choice, image)
    }
    const automatic = async (host, label) => (await answer(await visit(host, true), label)).verdict
    const status = frame => frame.executeJavaScript('navigator.permissions.query({name:"storage-access"}).then(p => p.state)')
    const allowed = await visit(first, true)
    const describe = frame => frame.executeJavaScript(`(async () => {
      const p = await navigator.permissions.query({ name: 'storage-access' })
      return { name: p.name, query: p.state, has: await document.hasStorageAccess() }
    })()`)
    results.regular = { ...(await answer(allowed, 'default access')), ...await describe(allowed) }
    checks.defaultSilent = results.regular.verdict === 'ok' && results.regular.has && results.regular.query === 'prompt' && !await saved(first)
    await page.executeJavaScript(`document.body.append(document.querySelector('iframe').cloneNode()); true`)
    const duplicate = await until(() => page.mainFrame.frames.find(frame => frame !== allowed && frame.url === embed + '/auto'), 'identical sibling')
    checks.duplicateAllowed = (await answer(duplicate, 'identical frame with cookie access')).verdict === 'ok' && !await saved(first)
    await mode('filter')
    checks.noInteractionOnLoad = await automatic(first, 'no interaction on load') === 'NotAllowedError'
    checks.noInteractionOnClick = (await request(await visit(first), 'no first-party interaction')).verdict === 'NotAllowedError' && !await saved(first)
    checks.sameSite = await automatic(same, 'same-site access') === 'ok' && !await saved(same)

    await page.loadURL(embed + '/first-party')
    await click(page.mainFrame)
    checks.noActivationOnLoad = await automatic(first, 'no iframe activation') === 'NotAllowedError'
    const passive = await visit(first)
    results.filtered = await describe(passive)
    checks.filteredBeforeGrant = results.filtered.query === 'prompt' && !results.filtered.has
    await click(page.mainFrame)
    await passive.executeJavaScript('ask()')
    checks.parentInsufficient = (await answer(passive, 'parent click')).verdict === 'NotAllowedError' && !await saved(first)
    const synthetic = await visit(first)
    await synthetic.executeJavaScript("document.querySelector('button').click()")
    checks.syntheticInsufficient = (await answer(synthetic, 'scripted click')).verdict === 'NotAllowedError' && !await saved(first)
    const a = await visit(first)
    results.childTopLevel = await a.executeJavaScript(`navigator.permissions.query({ name: 'top-level-storage-access', requestedOrigin: 'https://embedded.invalid' }).then(s => [s.name, s.state])`)
    checks.childTopLevel = results.childTopLevel[1] === 'prompt'
    checks.beforeChoice = await a.executeJavaScript(`navigator.permissions.query({ name: 'storage-access' }).then(s => (window.held = s).state)`) === 'prompt'
    results.a = await request(a, 'first parent', 'Allow', 'embedded')
    checks.embedApproved = results.a.prompt === 'storage-access' && results.a.origin === embed && results.a.verdict === 'ok'
    checks.heldAfterGrant = await until(() => a.executeJavaScript('window.held.state === "granted"'), 'held status after approval')
    checks.rememberedHere = await status(a) === 'granted'
    results.allowed = await describe(a)
    checks.availableAfterGrant = results.allowed.has
    // Chromium 156 still accepts the permission descriptor with the top-level API disabled.
    results.topLevel = await page.executeJavaScript(`(async () => ({
      secure: isSecureContext,
      embedded: typeof document.requestStorageAccess,
      onBehalf: 'requestStorageAccessFor' in document,
      query: await navigator.permissions.query({ name: 'top-level-storage-access', requestedOrigin: 'https://embedded.invalid' }).then(status => status.state, error => error.name)
    }))()`)
    checks.storageApiAvailable = results.topLevel.secure && results.topLevel.embedded === 'function'
    checks.noOnBehalfApi = !results.topLevel.onBehalf && results.topLevel.query === 'prompt'
    const b = await visit(second)
    results.before = await status(b)
    checks.newParent = results.before === 'prompt'
    results.b = await request(b, 'second parent', 'Not Now')
    checks.separatePrompt = results.b.prompt === 'storage-access' && results.b.origin === embed && results.b.verdict === 'NotAllowedError'
    checks.blockNotExposed = await status(b) === 'prompt'
    checks.explicitBlock = await saved(second) === 'block' && (await request(await visit(second), 'blocked pair')).verdict === 'NotAllowedError'
    await invoke('browser.resetPermissions', { origin: second })
    checks.onlyPairSaved = await saved(first) === 'allow' && !await saved(second) && !(await entries()).some(p => p.permission === 'top-level-storage-access')
    await mode('block')
    checks.pendingBlock = (await request(await visit(second), 'pending native block')).verdict === 'NotAllowedError' && !await saved(second)
    await mode('filter')
    const revisit = await visit(first, true)
    checks.appliesAfterReturn = await status(revisit) === 'granted' && (await answer(revisit, 'saved pair without click')).verdict === 'ok'
    await revisit.executeJavaScript(`navigator.permissions.query({ name: 'storage-access' }).then(s => { window.held = s; s.onchange = () => window.changed = s.state })`)
    await invoke('browser.resetPermissions', { origin: first })
    checks.heldAfterReset = await until(() => revisit.executeJavaScript('window.changed === "prompt" && window.held.state === "prompt"'), 'held status after reset')
    checks.parentReset = !await saved(first) && !await revisit.executeJavaScript('document.hasStorageAccess()')
    const fresh = await visit(first)
    checks.reconfirm = (await request(fresh, 'after parent reset', 'Allow')).prompt === 'storage-access'
    await mode(originalMode)
    originalMode = undefined
    await invoke('browser.setPermission', { origin: embed, permission: 'storage-access', setting: 'allow' })
    checks.noBlanketAllow = !(await entries()).some(p => p.permission === 'storage-access')
    const settingsId = await invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/storageAccess' })
    const prefs = await until(async () => webContents.fromId((await invoke('state.get')).tabs[settingsId]?.webContentsId ?? -1), 'settings')
    const read = expr => prefs.executeJavaScript(expr)
    const selector = 'document.querySelector(\'select[aria-label="Embedded content from ' + embed + ' on ' + first + '"]\')'
    await until(() => read(selector + '?.value === "allow"'), 'visible embedded site and parent')
    if (dir) req('node:fs').writeFileSync(dir + '/settings.png', await require('./capture-view.cjs')(prefs))
    await read(`const pairRow = ${selector}; pairRow.value = "block"; pairRow.dispatchEvent(new Event("change", { bubbles: true }))`)
    checks.blockPair = await until(async () => await saved(first) === 'block', 'pair block')
    await until(() => read(selector + '?.value === "block"'), 'blocked row')
    await read(`document.querySelector('button[title="Remove embedded content permission for ${embed} on ${first}"]').click()`)
    checks.removePair = await until(async () => !await saved(first), 'pair removal')
    // Neither parent has its own permission. Both must still be discoverable and independently resettable.
    await invoke('browser.setPermission', { origin: embed, permission: pair(first), setting: 'allow' })
    await invoke('browser.setPermission', { origin: embed, permission: pair(second), setting: 'block' })
    const base = 'openarc://browser-settings/privacy/content/'
    const site = origin => `document.querySelector('button[title="Delete data for ${new URL(origin).hostname}"]')?.parentElement?.querySelector('button')`
    const group = origin => `document.querySelector('[role="group"][aria-label="${origin}"]')`
    const openSites = async () => {
      await prefs.loadURL(base + 'all')
      await until(() => read(site(embed) + '?.innerText.includes("2 permissions")'), 'two embedded site permissions')
    }
    await openSites()
    checks.bothParentsListed = await read(`${site(first)}?.innerText.includes("1 permission") && ${site(second)}?.innerText.includes("1 permission") || false`)
    if (dir) req('node:fs').writeFileSync(dir + '/all-sites.png', await require('./capture-view.cjs')(prefs))
    await read(site(embed) + '.click()')
    await until(() => read('!!' + group(embed)), 'embedded domain')
    checks.embeddedDetails = await read(`${group(embed)}.querySelector('select[aria-label*="${first}"]')?.value === "allow" && ${group(embed)}.querySelector('select[aria-label*="${second}"]')?.value === "block"`)
    const parent = group(first)
    const parentSelect = `${parent}?.querySelector('select[aria-label*="${embed}"]')`
    const reset = `[...${parent}.querySelectorAll('button')].find(b => b.textContent.trim() === "Reset permissions")`
    checks.parentDetails = false
    if (checks.bothParentsListed) {
      await openSites()
      await read(site(first) + '.click()')
      await until(() => read('!!' + parent), 'parent domain')
      checks.parentDetails = await read(`${parentSelect}?.value === "allow" && !${parent}.innerText.includes("${second}")`)
    }
    await prefs.loadURL(base + 'site/' + encodeURIComponent(first))
    await until(() => read('!!' + parent), 'parent origin')
    checks.parentOnlyResetEnabled = await read(`${parentSelect}?.value === "allow" && ${reset}?.disabled === false`)
    if (dir) req('node:fs').writeFileSync(dir + '/parent.png', await require('./capture-view.cjs')(prefs))
    checks.independentReset = false
    if (checks.parentOnlyResetEnabled) {
      await read(reset + '.click()')
      await until(() => read(`!${parentSelect} && ${reset}?.disabled`), 'parent permission removed')
      checks.independentReset = !await saved(first) && await saved(second) === 'block'
    }
    await invoke('browser.resetPermissions', { origin: embed })
    checks.embedReset = !await saved(first) && !await saved(second)
    return { checks, results, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    server.close()
    server.closeAllConnections()
    if (originalMode) await invoke('settings.update', { thirdPartyCookies: originalMode })
  }
}
