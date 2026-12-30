// Drive a real settings sheet, external deliveries and fresh destination sessions using only loopback URLs.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Expected isolated browser')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const action = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const main = (...args) => action(shell, ...args)
  const state = () => main('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires an empty profile')
  const checks = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 100; i++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const server = req('node:http').createServer((q, r) => {
    r.setHeader('Content-Type', 'text/html')
    r.end('<title>Fixture</title><a target="_blank" href="/work/link">Open</a>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port
  try {
    const home = initial.spaces[0].id
    const profile = await main('profile.new', { name: 'Team' })
    const work = await main('space.new', { name: 'Work', icon: '💼', profileId: profile })
    const destination = 'space:' + work
    const selectHome = () => main('space.activate', { spaceId: home })
    await selectHome()
    const page = async id => until(async () => {
      const wc = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
      return wc && wc.getTitle() === 'Fixture' && !wc.isLoading() && wc
    }, 'loaded page')
    const sourceId = await main('tab.new', { url: base + '/start' })
    const source = await page(sourceId)
    const homeSession = source.session
    await main('settings.open', { section: 'air-traffic-control' })
    const pane = await until(() => webContents.getAllWebContents().find(w => w.getURL().startsWith('openarc://settings/') && !w.isLoading()), 'settings')
    const js = code => pane.executeJavaScript(code)
    const click = async text => {
      const button = '[...document.querySelectorAll("dialog button")].find(b=>b.innerText.trim()===' + JSON.stringify(text) + '&&!b.disabled)'
      await until(() => js('!!' + button), text)
      await js(button + '.click()')
      await wait(80)
    }
    const change = async (label, value) => {
      await js(`(() => {
        const el = document.querySelector('[aria-label="' + ${JSON.stringify(label)} + '"]')
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value').set.call(el,${JSON.stringify(value)})
        el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input',{bubbles:true}))
      })()`)
      await wait(60)
    }
    await until(() => js(`!!document.querySelector('[aria-label="Default destination"]')`), 'routing dialog')
    const doneDisabled = () => js('[...document.querySelectorAll("dialog button")].some(b => b.innerText.trim() === "Done" && b.disabled)')
    const warning = () => js('document.querySelector("dialog [role=alert]")?.textContent ?? ""')
    const initialRoutes = { linkRouting: { routes: [] }, openExternalLinksInLittleArc: initial.settings.openExternalLinksInLittleArc }
    const draft = { config: { linkRouting: { defaultSpaceId: work, routes: [] }, openExternalLinksInLittleArc: false }, expected: initialRoutes, profiles: { [work]: profile } }
    await change('Default destination', destination)
    await main('space.update', { spaceId: work, profileId: initial.profiles[0].id })
    await wait(240)
    checks.profileChanged = await doneDisabled() && /profile/i.test(await warning())
    checks.staleProfileIPC = await action(pane, 'settings.saveLinkRouting', draft) === false && !(await state()).settings.linkRouting?.defaultSpaceId
    if (dir) req('node:fs').writeFileSync(dir + '/changed-profile.png', await require('./capture-view.cjs')(pane))
    // Archive two pages before changing the owner of their original Space.
    const archiveInWork = async path => {
      const tabId = await main('tab.new', { url: base + path, spaceId: work })
      await page(tabId)
      await main('tab.rename', { tabId, title: 'Saved title' })
      await main('tab.close', { tabId })
      return until(async () => (await state()).archive.find(a => a.url === base + path), 'old Work archive')
    }
    const routed = await archiveInWork('/work/reassigned')
    const unrouted = await archiveInWork('/other-reassigned')
    checks.originalOwner = [routed, unrouted].every(a => a.spaceId === work && a.profileId === initial.profiles[0].id)
    await selectHome()
    await main('space.update', { spaceId: work, profileId: profile })
    await wait(240)
    checks.originalProfile = !await doneDisabled()
    const little = !initial.settings.openExternalLinksInLittleArc
    await main('settings.update', { openExternalLinksInLittleArc: little })
    await wait(240)
    checks.staleDefault = await doneDisabled() && /changed/i.test(await warning())
    checks.staleDefaultIPC = await action(pane, 'settings.saveLinkRouting', draft) === false
    if (dir) req('node:fs').writeFileSync(dir + '/stale-routes.png', await require('./capture-view.cjs')(pane))
    await click('Reload routes')
    checks.reloadDefault = await js(`document.querySelector('[aria-label="Default destination"]').value`) === (little ? 'little' : 'recent')
    checks.keptNewDefault = !(await state()).settings.linkRouting?.defaultSpaceId && (await state()).settings.openExternalLinksInLittleArc === little
    const extra = await main('space.new', { name: 'New Space', profileId: profile })
    await until(() => js(`!!document.querySelector('option[value="space:${extra}"]')`), 'new destination')
    await change('Default destination', 'space:' + extra)
    checks.addedSpace = !await doneDisabled() && !await warning()
    await change('Default destination', 'recent')
    await selectHome()
    await main('space.delete', { spaceId: extra })
    await click('New Route')
    await change('Destination 1', destination)
    await change('URL pattern 1', '*.example.test')
    checks.rejectWildcard = await doneDisabled() && await js('document.querySelector("dialog").innerText.includes("without a path or wildcard")')
    if (dir) req('node:fs').writeFileSync(dir + '/invalid-domain.png', await require('./capture-view.cjs')(pane))
    await change('URL pattern 1', '%2a.example.test')
    checks.rejectEscapedWildcard = await doneDisabled()
    await change('URL pattern 1', '＊.example.test')
    checks.rejectFullWidthWildcard = await doneDisabled()
    await change('URL pattern 1', '[2001:db8::1]')
    await change('Test an incoming link', 'https://[2001:0db8:0:0:0:0:0:1]:8443/path')
    checks.ipv6 = !await doneDisabled() && await js('document.querySelector("dialog [role=status]").textContent.includes("Work")')
    if (dir) req('node:fs').writeFileSync(dir + '/ipv6.png', await require('./capture-view.cjs')(pane))
    await change('Match 1', 'starts')
    await change('URL pattern 1', 'docs.test/path')
    checks.rejectBarePrefix = await doneDisabled()
    await change('URL pattern 1', 'https://docs.test:65536/')
    checks.rejectPort = await doneDisabled() && await js('document.querySelector("dialog").innerText.includes("65535")')
    if (dir) req('node:fs').writeFileSync(dir + '/invalid-port.png', await require('./capture-view.cjs')(pane))
    await change('URL pattern 1', 'https://team@docs.test/')
    checks.rejectUserinfo = await doneDisabled()
    await change('URL pattern 1', 'https://[2001:db8:')
    checks.partialIPv6 = !await doneDisabled()
    await change('Match 1', 'contains')
    await change('URL pattern 1', '/新 文/')
    await change('Destination 1', destination)
    await change('Default destination', 'recent')
    await change('Test an incoming link', base + '/%E6%96%B0%20%E6%96%87/test')
    checks.encodedPreview = await js('document.querySelector("dialog [role=status]").textContent.includes("Work")')
    await change('URL pattern 1', 'bücher.test/新 文/')
    await change('Test an incoming link', 'https://docs.xn--bcher-kva.test/%E6%96%B0%20%E6%96%87/test')
    checks.internationalPreview = await js('document.querySelector("dialog [role=status]").textContent.includes("Work")')
    if (dir) req('node:fs').writeFileSync(dir + '/international.png', await require('./capture-view.cjs')(pane))
    const inWork = () => js('document.querySelector("dialog [role=status]").textContent.includes("Work")')
    await change('Match 1', 'starts')
    await change('URL pattern 1', 'https://docs.test/team/../docs/')
    await change('Test an incoming link', 'https://docs.test/docs/report')
    checks.normalizedPath = await inWork()
    if (dir) req('node:fs').writeFileSync(dir + '/path.png', await require('./capture-view.cjs')(pane))
    await change('Test an incoming link', 'https://docs.test/team%2F..%2Fdocs/report')
    checks.literalSlashes = !await inWork()
    await change('Match 1', 'contains')
    await change('URL pattern 1', 'docs.test/team/%2e./docs/')
    await change('Test an incoming link', 'https://sub.docs.test/docs/report')
    checks.barePath = await inWork()
    await change('URL pattern 1', 'q=team report')
    await change('Test an incoming link', 'https://docs.test/?q=team+report')
    checks.formPreview = await inWork()
    if (dir) req('node:fs').writeFileSync(dir + '/form.png', await require('./capture-view.cjs')(pane))
    await change('Test an incoming link', 'https://docs.test/?q=team%2Breport')
    checks.queryPlus = !await inWork()
    await change('Test an incoming link', base + '/search?q=team+report&sort=a+b')
    await change('URL pattern 1', 'q=team report&sort=a%20b')
    checks.explicitSpacePreview = !await inWork()
    await change('URL pattern 1', 'q=team report&sort=a+b')
    checks.mixedFormPreview = await inWork()
    if (dir) req('node:fs').writeFileSync(dir + '/mixed-form.png', await require('./capture-view.cjs')(pane))
    await change('Match 1', 'starts')
    await change('URL pattern 1', 'https://docs.test:443?q="team"')
    await change('Test an incoming link', 'https://docs.test/?q=%22team%22')
    checks.defaultPortPreview = await inWork()
    if (dir) req('node:fs').writeFileSync(dir + '/quoted.png', await require('./capture-view.cjs')(pane))
    await change('Test an incoming link', 'https://docs.test:8443/?q=%22team%22')
    checks.nondefaultPort = !await inWork()
    await change('URL pattern 1', 'https://docs.test:808')
    await change('Test an incoming link', 'https://docs.test:8080/work')
    checks.portPrefix = !await inWork()
    if (dir) req('node:fs').writeFileSync(dir + '/port.png', await require('./capture-view.cjs')(pane))
    await change('Match 1', 'contains')
    await change('URL pattern 1', 'docs.test:808')
    checks.barePortPrefix = !await inWork()
    await change('Test an incoming link', 'https://docs.test:808/work')
    checks.portMatch = await inWork()
    await change('URL pattern 1', '/work/')
    await change('Test an incoming link', base + '/work/test')
    await main('space.update', { spaceId: work, profileId: initial.profiles[0].id })
    await until(doneDisabled, 'rule owner warning')
    await click('Use these profiles')
    checks.reviewedOwner = !await doneDisabled() && await js(`document.querySelector('[aria-label="URL pattern 1"]').value === '/work/'`)
    await main('space.update', { spaceId: work, profileId: profile })
    await until(doneDisabled, 'changed owner on return')
    await click('Use these profiles')
    await click('Add Condition')
    await change('Match 1.2', 'domain')
    await change('URL pattern 1.2', 'different.example.test')
    checks.allConditions = !await inWork()
    await change('Condition mode 1', 'any')
    checks.anyCondition = await inWork()
    await change('Condition mode 1', 'all')
    await change('Match 1.2', 'app')
    await change('Bundle ID 1.2', 'not/an/app')
    checks.rejectAppPath = await js('[...document.querySelectorAll("dialog button")].some(b => b.innerText.trim() === "Done" && b.disabled)')
    await change('Bundle ID 1.2', 'test.openarc.Mail')
    checks.noSender = !await inWork()
    await change('Test source app', 'test.openarc.Mail')
    checks.sourceAndURL = await inWork()
    await change('Bundle ID 1.2', 'test.openarc.mail')
    checks.senderCase = await inWork() && await js(`document.querySelector('[aria-label="Test source app"]').value === 'test.openarc.mail'`)
    await click('Add Condition')
    await change('Match 1.3', 'app')
    await change('Bundle ID 1.3', 'test.openarc.Mail')
    checks.senderDuplicates = await inWork() && await js(`document.querySelector('[aria-label="Test source app"]').options.length === 2`)
    await js(`document.querySelector('[aria-label="Remove condition 1.3"]').click()`)
    await wait(100)
    await change('Test an incoming link', base + '/other')
    checks.sourceAlone = !await inWork()
    await change('Test an incoming link', base + '/work/test')
    if (dir) req('node:fs').writeFileSync(dir + '/sources.png', await require('./capture-view.cjs')(pane))
    await change('Match 1.2', 'domain')
    await change('URL pattern 1.2', '127.0.0.1')
    checks.preview = await js('document.querySelector("dialog [role=status]").textContent.includes("Work")') && Object.keys((await state()).tabs).length === 1
    if (dir) req('node:fs').writeFileSync(dir + '/routes.png', await require('./capture-view.cjs')(pane))
    const status = () => js('document.querySelector("dialog [role=status]").textContent')
    const clickLabel = label => js('document.querySelector(' + JSON.stringify('[aria-label="' + label + '"]') + ')?.click()')
    await click('New Route')
    await change('Match 2', 'starts')
    await change('URL pattern 2', base + '/work/special')
    await change('Destination 2', 'space:' + home)
    await change('Test an incoming link', base + '/work/special')
    checks.firstRule = await inWork() && (await status()).includes('Rule 1')
    await clickLabel('Move rule 2 up')
    await wait(100)
    checks.reorderedPreview = !await inWork() && (await status()).includes('Rule 1')
    await change('Test an incoming link', base + '/work/ordinary')
    checks.secondRule = await inWork() && (await status()).includes('Rule 2')
    await js(`document.querySelector('[aria-label="Test an incoming link"]').focus()`)
    if (dir) req('node:fs').writeFileSync(dir + '/winner.png', await require('./capture-view.cjs')(pane))
    await clickLabel('Show rule 2')
    await wait(120)
    checks.findRule = await js('document.activeElement?.getAttribute("aria-label") === "URL pattern 2"')
    await change('Test an incoming link', base + '/unmatched')
    checks.defaultPreview = (await status()).includes('Default') && !(await status()).includes('Rule ')
    await clickLabel('Delete rule 1')
    await wait(100)
    await click('Done')
    await until(async () => (await state()).settings.linkRouting?.routes[0]?.destination === destination, 'saved route')
    const deliver = path => app.emit('open-url', { preventDefault() {} }, base + path)
    const find = path => until(async () => Object.values((await state()).tabs).find(t => t.url === base + path), path)
    deliver('/work/item')
    const item = await find('/work/item')
    checks.external = item.profileId === profile && item.spaceId === work
    checks.session = (await page(item.id)).session !== homeSession
    await selectHome()
    deliver('/other')
    checks.fallback = (await find('/other')).spaceId === home
    const savedRouting = (await state()).settings.linkRouting
    await main('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'starts', value: base + '/team/../docs/' }], destination }
    ] } })
    deliver('/team/../docs/report')
    const report = await find('/docs/report')
    checks.pathSession = report.spaceId === work && (await page(report.id)).session === (await page(item.id)).session
    await selectHome()
    const bar = webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay'))
    const typeAddress = async input => {
      await main('command.run', { id: 'tab.new' })
      await until(() => bar.executeJavaScript('document.activeElement?.matches("input[role=combobox]") && !document.activeElement.value'), 'Command Bar')
      await bar.insertText(input)
      await until(() => bar.executeJavaScript('document.activeElement.value === ' + JSON.stringify(input)), 'typed path')
      bar.debugger.attach('1.3')
      try {
        for (const type of ['rawKeyDown', 'keyUp']) await bar.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
      } finally {
        bar.debugger.detach()
      }
    }
    await typeAddress(base + '/entry/%2e./docs/typed')
    const direct = await find('/docs/typed')
    checks.typedPath = direct.spaceId === work && (await page(direct.id)).session === (await page(item.id)).session
    const special = { mode: 'all', conditions: [{ match: 'starts', value: base + '/work/special' }], destination: 'space:' + home }
    for (const order of ['specific', 'general']) {
      const specific = order === 'specific'
      const routes = specific ? [special, ...savedRouting.routes] : [...savedRouting.routes, special]
      await main('settings.update', { linkRouting: { routes } })
      for (const via of ['external', 'typed']) {
        await main('space.activate', { spaceId: specific ? work : home })
        const path = '/work/special/' + order + '/' + via
        if (via === 'external') deliver(path)
        else await typeAddress(base + path)
        const target = await find(path)
        checks[order + via] = target.spaceId === (specific ? home : work) && (await page(target.id)).session === (specific ? homeSession : (await page(item.id)).session)
      }
    }
    await selectHome()
    await main('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'starts', value: base.slice(0, -1) }], destination }
    ] } })
    deliver('/port-prefix')
    const portTab = await find('/port-prefix')
    checks.portSession = portTab.spaceId === home && (await page(portTab.id)).session === homeSession
    await selectHome()
    await main('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'contains', value: "q=O'Neil" }], destination }
    ] } })
    const lookup = '/directory?q=O%27Neil'
    deliver(lookup)
    const located = await find(lookup)
    checks.querySession = located.spaceId === work && (await page(located.id)).session === (await page(item.id)).session
    await selectHome()
    await main('settings.update', { linkRouting: { routes: [
      { mode: 'all', conditions: [{ match: 'starts', value: base + '/search?q=team report' }], destination }
    ] } })
    for (const kind of ['externalForm', 'typedForm', 'literalPlus']) {
      await selectHome()
      const path = '/search?q=team' + (kind === 'literalPlus' ? '%2B' : '+') + 'report&entry=' + kind
      if (kind === 'typedForm') await typeAddress(base + path)
      else deliver(path)
      const target = await find(path)
      const routed = kind !== 'literalPlus'
      checks[kind] = target.spaceId === (routed ? work : home) && (await page(target.id)).session === (routed ? (await page(item.id)).session : homeSession)
    }
    const targeted = await main('tab.new', { url: base + '/search?q=team+report&entry=explicit', spaceId: home, route: true })
    checks.explicitSpace = (await state()).tabs[targeted].spaceId === home && (await page(targeted)).session === homeSession
    for (const [name, sort, routed] of [['explicitEncoding', 'a%20b', false], ['mixedForm', 'a+b', true]]) {
      await main('settings.update', { linkRouting: { routes: [
        { mode: 'all', conditions: [{ match: 'contains', value: 'q=team report&sort=' + sort }], destination }
      ] } })
      for (const via of ['external', 'typed', 'click']) {
        await selectHome()
        const path = '/search?q=team+report&sort=a+b&entry=' + name + via
        if (via === 'external') deliver(path)
        else if (via === 'typed') await typeAddress(base + path)
        else {
          await main('tab.activate', { tabId: sourceId })
          await wait(300)
          await source.executeJavaScript('document.querySelector("a").href = ' + JSON.stringify(path))
          for (const type of ['mouseDown', 'mouseUp']) source.sendInputEvent({ type, x: 18, y: 15, button: 'left', clickCount: 1 })
        }
        const result = await find(path)
        checks[name + via] = result.spaceId === (routed ? work : home) && (await page(result.id)).session === (routed ? (await page(item.id)).session : homeSession)
      }
    }
    await source.executeJavaScript('document.querySelector("a").href = "/work/link"')
    await selectHome()
    await main('settings.update', { linkRouting: savedRouting })
    const typed = await main('tab.new', { url: base + '/work/typed', route: true })
    checks.command = (await state()).tabs[typed].spaceId === work
    await selectHome()
    await main('tab.activate', { tabId: sourceId })
    await wait(300)
    for (const type of ['mouseDown', 'mouseUp']) source.sendInputEvent({ type, x: 18, y: 15, button: 'left', clickCount: 1 })
    checks.anchor = (await find('/work/link')).profileId === profile
    const teamSession = (await page(item.id)).session
    const gestures = []
    const record = (_, url) => gestures.push(url)
    source.ipc.on('openarc-link-gesture', record)
    for (const [name, handler, routed, button = 'left'] of [
      ['rulesDisabled', '', false],
      ['stoppedTarget', 'span.onclick = e => e.stopPropagation()', true],
      ['stoppedParent', 'document.onclick = e => e.stopPropagation()', true],
      ['stoppedCapture', 'document.addEventListener("click", e => e.stopPropagation(), { capture: true, once: true })', true],
      ['stoppedMiddle', 'link.removeAttribute("target"); span.onauxclick = e => e.stopPropagation()', true, 'middle'],
      ['cancelledTarget', 'span.onclick = replace', false],
      ['cancelledParent', 'document.onclick = e => { e.stopPropagation(); replace(e) }', false],
      ['cancelledWindow', 'window.addEventListener("click", replace, { once: true })', false],
      ['changedAddress', 'link.href = "/other"; link.onclick = () => { link.href = path }', true],
      ['upperBlank', 'link.target = "_BLANK"', true],
      ['svgAnchor', 'document.body.innerHTML = svg', true]
    ]) {
      await selectHome()
      await main('tab.activate', { tabId: sourceId })
      if (name === 'rulesDisabled') await main('settings.update', { linkRouting: { routes: [] } })
      await wait(250)
      const path = '/work/' + name
      await source.executeJavaScript(`(() => {
        const path = '${path}'
        document.onclick = null
        document.body.innerHTML = '<a target="_blank" href="${path}"><span>Open</span></a>'
        const link = document.querySelector('a')
        const span = document.querySelector('span')
        const svg = '<svg width="120" height="60"><a target="_blank" href="${path}"><rect width="100" height="40" /></a></svg>'
        const replace = e => { e.preventDefault(); window.open(link.href, '_blank') }
        ${handler}
      })()`)
      gestures.length = 0
      for (const type of ['mouseDown', 'mouseUp']) source.sendInputEvent({ type, x: 18, y: 15, button, clickCount: 1 })
      const opened = await find(path)
      checks[name] = opened.spaceId === (routed ? work : home) && (await page(opened.id)).session === (routed ? teamSession : homeSession)
      checks[name + 'Gesture'] = routed ? gestures.length === 1 && gestures[0] === base + path : !gestures.length
      if (name === 'rulesDisabled') await main('settings.update', { linkRouting: savedRouting })
    }
    source.ipc.off('openarc-link-gesture', record)
    await selectHome()
    await main('tab.activate', { tabId: sourceId })
    await wait(300)
    await source.executeJavaScript(`document.body.innerHTML = '<button>Sign in</button>'
      document.querySelector('button').onclick = () => window.open('/work/script', '_blank')
      true`)
    for (const type of ['mouseDown', 'mouseUp']) source.sendInputEvent({ type, x: 18, y: 15, button: 'left', clickCount: 1 })
    checks.scriptKeepsOpener = (await find('/work/script')).spaceId === home
    await selectHome()
    const closed = await main('tab.new', { url: base + '/work/restore', spaceId: home })
    await page(closed)
    await main('tab.close', { tabId: closed })
    const entry = await until(async () => (await state()).archive.find(a => a.url === base + '/work/restore'), 'archived tab')
    await main('archive.restore', { id: entry.id })
    checks.archive = (await find('/work/restore')).profileId === profile && !(await state()).archive.some(a => a.id === entry.id)
    await selectHome()
    await main('archive.restore', { id: unrouted.id })
    const fallback = await find('/other-reassigned')
    checks.archiveFallback = fallback.spaceId === home && fallback.customTitle === 'Saved title' && (await page(fallback.id)).session === homeSession
    await main('archive.restore', { id: routed.id })
    const restored = await find('/work/reassigned')
    checks.archiveReassigned = restored.spaceId === work && restored.profileId === profile && !restored.customTitle && (await page(restored.id)).session === (await page(item.id)).session
    checks.archiveRemoved = !(await state()).archive.some(a => a.id === routed.id || a.id === unrouted.id)
    const same = await archiveInWork('/work/same')
    await main('archive.restore', { id: same.id })
    const unchanged = await find('/work/same')
    checks.archiveUnchanged = unchanged.spaceId === work && unchanged.customTitle === 'Saved title' && unchanged.id === same.reopen?.id
    await selectHome()
    const inc = await require('./open-test-window.cjs')(req, 'incognito', () => main('app.newWindow', { incognito: true }))
    const privateId = await action(inc.shell, 'tab.new', { url: base + '/work/private', route: true })
    checks.private = (await action(inc.shell, 'state.get')).tabs[privateId]?.windowScope === inc.win.id && !(await state()).tabs[privateId]
    const saved = (await state()).settings.linkRouting
    const overlap = { mode: 'all', conditions: [{ match: 'contains', value: '/work/' }], destination: 'little' }
    const earlier = { openExternalLinksInLittleArc: false, linkRouting: { routes: [...saved.routes, overlap] } }
    const reordered = { routes: [overlap, ...saved.routes] }
    await main('settings.update', { linkRouting: reordered })
    checks.changedOrder = await action(pane, 'settings.saveLinkRouting', {
      ...draft, expected: { linkRouting: earlier.linkRouting, openExternalLinksInLittleArc: false }
    }) === false && (await state()).settings.linkRouting.routes[0].destination === 'little'
    await main('settings.update', { linkRouting: { ...saved, defaultSpaceId: work } })
    await action(inc.shell, 'settings.update', { openExternalLinksInLittleArc: true })
    const preserved = (await state()).settings
    checks.privateDefault = preserved.linkRouting?.defaultSpaceId === work && !preserved.openExternalLinksInLittleArc
    const privateSettings = await action(inc.shell, 'tab.new', { url: 'openarc://browser-settings/defaultBrowser' })
    const prefs = await until(async () => {
      const id = (await action(inc.shell, 'state.get')).tabs[privateSettings]?.webContentsId
      const wc = id && webContents.fromId(id)
      return wc && !wc.isLoading() && wc.getURL().includes('defaultBrowser') && wc
    }, 'private browser settings')
    await until(() => prefs.executeJavaScript('document.body.innerText.includes("Change link routing in a regular window")'), 'read-only private link default')
    checks.privateControl = await prefs.executeJavaScript(`[...document.querySelectorAll('[role=switch]')].some(el => el.getAttribute('aria-disabled') === 'true' && el.innerText.includes('Little OpenArc'))`)
    await main('settings.update', { openExternalLinksInLittleArc: false })
    checks.unchangedFallback = (await state()).settings.linkRouting?.defaultSpaceId === work
    await main('settings.update', { linkRouting: { ...saved, defaultSpaceId: work } })
    await main('browser.resetSettings')
    const reset = (await state()).settings
    checks.resetKeepsRoutes = reset.linkRouting?.defaultSpaceId === work && !reset.openExternalLinksInLittleArc &&
      JSON.stringify(reset.linkRouting.routes) === JSON.stringify(saved.routes)
    await main('settings.update', { openExternalLinksInLittleArc: true })
    const enabled = (await state()).settings
    checks.enableLittle = !enabled.linkRouting?.defaultSpaceId && enabled.openExternalLinksInLittleArc && enabled.linkRouting?.routes.length === 1
    await main('space.delete', { spaceId: work })
    checks.deleted = !(await state()).settings.linkRouting.routes.length
    // Closing the last regular window must not redirect an incoming work link
    // into the first profile, even with a private window still open.
    const last = await main('space.new', { name: 'Last', icon: '📁', profileId: profile })
    await main('space.activate', { spaceId: last })
    await main('settings.update', {
      openExternalLinksInLittleArc: true,
      linkRouting: { routes: [{ mode: 'all', conditions: [{ match: 'contains', value: '/return' }], destination: 'recent' }] }
    })
    const anchor = await main('tab.new', { url: base + '/before-close' })
    const workSession = (await page(anchor)).session
    const regular = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
    regular.close()
    await until(() => regular.isDestroyed(), 'closing last regular window')
    const mini = await require('./open-test-window.cjs')(req, 'little', () => deliver('/after-close'))
    const miniState = mini.state.windows[mini.win.id]
    const miniId = miniState.activeTabBySpace[miniState.activeSpaceId]
    const miniPage = await until(async () => {
      const snapshot = await action(mini.shell, 'state.get')
      const wc = webContents.fromId(snapshot.tabs[miniId]?.webContentsId ?? -1)
      return wc && wc.getTitle() === 'Fixture' && wc
    }, 'incoming Little page')
    checks.lastProfile = miniState.profileId === profile && workSession !== homeSession && miniPage.session === workSession
    const returned = await action(mini.shell, 'tab.new', { url: base + '/return', route: true })
    const after = await action(mini.shell, 'state.get')
    const target = Object.values(after.windows).find(w => w.kind === 'main')
    checks.lastSpace = !!target && target.activeSpaceId === last && after.tabs[returned]?.spaceId === last &&
      after.tabs[returned].profileId === profile && after.windows[mini.win.id].activeTabBySpace[miniState.activeSpaceId] === miniId
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
