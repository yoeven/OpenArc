// Real Settings and Permissions API in an isolated profile. No LAN requests or device discovery.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const before = await state()
  if (Object.keys(before.tabs).length || before.profiles.length !== 1) throw Error('Requires a fresh test profile')
  const checks = {}
  const samples = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 80; i++) {
      const value = await fn()
      if (value) return value
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const open = async url => {
    const tabId = await invoke('tab.new', { url })
    const wc = await until(async () => webContents.fromId((await state()).tabs[tabId].webContentsId), 'tab')
    await until(() => wc.getURL() && wc.getURL() !== 'about:blank' && !wc.isLoading(), url)
    return { tabId, run: expr => wc.executeJavaScript(expr), wc }
  }
  const server = req('node:http').createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'" })
    res.end('<!doctype html><title>Network permission test</title>')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  const keys = ['local-network', 'loopback-network', 'local-network-access']
  const set = (permission, setting) => invoke('browser.setPermission', { origin, permission, setting })
  const defaults = blockedPermissions => invoke('settings.update', { blockedPermissions })
  try {
    const { run, tabId } = await open(origin + '/')
    checks.secureContext = await run('isSecureContext')
    const descriptors = [...keys, 'clipboard-read', 'local-fonts', 'window-management', 'idle-detection', 'midi', 'screen-wake-lock', 'background-sync', 'persistent-storage', 'captured-surface-control']
    samples.support = await run(`(async () => {
      window.handles = {}
      window.events = {}
      return Object.fromEntries(await Promise.all(${JSON.stringify(descriptors)}.map(async name => {
        try {
          const status = await navigator.permissions.query({name})
          handles[name] = status
          events[name] = []
          status.onchange = () => events[name].push(status.state)
          return [name, status.state]
        } catch (e) {
          return [name, e.name]
        }
      })))
    })()`)
    const supported = keys.filter(key => ['denied', 'granted', 'prompt'].includes(samples.support[key]))
    checks.queryAvailable = supported.length === keys.length
    const expectedEvents = Object.fromEntries(supported.map(key => [key, []]))
    const inspect = async (name, local = 'ask', loopback = 'ask', legacy = 'ask') => {
      const expected = [local, loopback, legacy]
      const states = { ask: 'prompt', allow: 'granted', block: 'denied' }
      const rows = await invoke('site.permissions', { tabId })
      const settings = keys.map(key => rows.find(row => row.permission === key)?.setting)
      checks[name + 'Settings'] = settings.every((value, i) => value === expected[i])
      await wait(180)
      const actual = await run(`Object.fromEntries(${JSON.stringify(supported)}.map(name => [name, handles[name].state]))`)
      for (const key of supported) {
        const target = states[expected[keys.indexOf(key)]]
        if ((expectedEvents[key].at(-1) ?? 'prompt') !== target) expectedEvents[key].push(target)
        checks[name + ' ' + key] = actual[key] === target
      }
      samples[name] = { settings, actual }
    }
    await inspect('initial')
    await defaults(['local-network'])
    await inspect('localDefault', 'block')
    await set('local-network', 'allow')
    await inspect('localException', 'allow')
    await set('loopback-network', 'block')
    await inspect('loopbackException', 'allow', 'block')
    await set('local-network-access', 'allow')
    await inspect('legacyException', 'allow', 'block', 'allow')
    await set('local-network-access', 'ask')
    const select = 'document.querySelector("select[aria-label=Permission]")'
    const radios = 'document.querySelectorAll("[role=radio]")'
    for (const [route, value] of [['localNetwork', 'allow'], ['loopbackNetwork', 'block']]) {
      const settings = await open('openarc://browser-settings/privacy/content/' + route)
      await until(() => settings.run(select + ' && ' + radios + '.length === 2'), route)
      checks[route + 'Listed'] = await settings.run(select + '?.value === ' + JSON.stringify(value) + ' && document.body.innerText.includes(' + JSON.stringify(origin) + ')')
      if (dir) req('node:fs').writeFileSync(req('node:path').join(dir, route + '.png'), await require('./capture-view.cjs')(settings.wc))
      await settings.run('document.querySelector("button[title=Remove]").click()')
      await until(() => settings.run('!' + select), route + ' removal')
      if (route === 'localNetwork') {
        await inspect('localReset', 'block', 'block')
        await settings.run(radios + '[0].click()')
        await until(async () => !(await state()).settings.blockedPermissions.includes('local-network'), 'local ask')
        await inspect('localAsk', 'ask', 'block')
      } else {
        await inspect('loopbackReset')
        await settings.run(radios + '[1].click()')
        await until(async () => (await state()).settings.blockedPermissions.includes('loopback-network'), 'loopback block')
        await inspect('loopbackDefault', 'ask', 'block')
      }
    }
    await defaults([])
    await inspect('reset')
    samples.changes = await run('events')
    for (const key of supported) checks[key + 'Changes'] = samples.changes[key].join() === expectedEvents[key].join()
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
    server.closeAllConnections()
  }
}
