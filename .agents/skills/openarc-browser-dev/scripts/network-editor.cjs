// Development only. Mock Electron's proxy and DNS boundaries before editing any preference.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, session } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires a fresh empty profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, label) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) return result
      await wait(45)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const base = 'openarc://browser-settings/'
  const id = await act('tab.new', { url: base + 'system' })
  const page = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1), 'settings')
  const ui = code => page.executeJavaScript(code)
  const checks = {}
  const calls = []
  const undo = []
  const mock = (owner, key, run) => {
    const original = Object.getOwnPropertyDescriptor(owner, key)
    Object.defineProperty(owner, key, { value: run, configurable: true })
    undo.push(() => original ? Object.defineProperty(owner, key, original) : Reflect.deleteProperty(owner, key))
    if (owner[key] !== run) throw Error('Missing mock ' + key)
  }
  const control = label => 'document.querySelector(' + JSON.stringify('[aria-label="' + label + '"]') + ')'
  const alert = 'document.querySelector("[role=alert]")'
  const save = '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()==="Save"&&b.offsetWidth)'
  const select = async (name, value) => {
    await until(() => ui('!!' + control(name) + ' && !' + control(name) + '.disabled'), name)
    await ui('((el)=>{el.value=' + JSON.stringify(value) + ';el.dispatchEvent(new Event("change",{bubbles:true}))})(' + control(name) + ')')
    await wait(90)
  }
  const enter = async name => {
    await ui(control(name) + '.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}))')
    await wait(80)
  }
  const input = async (name, value) => {
    await until(() => ui('!!' + control(name) + ' && !' + control(name) + '.disabled'), name)
    await ui('((el)=>{el.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,' + JSON.stringify(value) + ');el.dispatchEvent(new InputEvent("input",{bubbles:true}))})(' + control(name) + ')')
    await wait(70)
  }
  const image = async (label, name) => {
    await ui(control(name) + '.scrollIntoView({block:"center"})')
    await wait(150)
    checks[label + 'Fits'] = await ui('(() => {const r=' + control(name) + '.getBoundingClientRect();const b=' + save + '.getBoundingClientRect();return r.left>=0&&b.right<=innerWidth&&r.top>0&&b.bottom<innerHeight})()')
    if (dir) req('node:fs').writeFileSync(dir + '/' + label + '.png', await require('./capture-view.cjs')(page))
  }
  try {
    win.setSize(...win.getMinimumSize())
    await until(() => ui('!!' + control('Proxy')), 'system page')
    if (page.session === session.defaultSession) throw Error('Unexpected settings session')
    const sessions = new Set(webContents.getAllWebContents().map(w => w.session))
    for (const ses of sessions) {
      mock(ses, 'setProxy', async config => {
        calls.push(config)
        if (config.proxyRules === 'fail.test:1234') throw Error('private proxy details')
      })
      mock(ses, 'closeAllConnections', async () => undefined)
    }
    mock(app, 'configureHostResolver', config => {
      calls.push(config)
      if (config.secureDnsServers[0]?.includes('reject.test')) throw Error('private provider details')
    })
    await select('Proxy', 'direct')
    await until(async () => (await state()).settings.proxy.mode === 'direct', 'direct')
    const start = calls.length
    await select('Proxy', 'manual')
    checks.draftOnly = (await state()).settings.proxy.mode === 'direct' && calls.length === start
    for (const bad of ['ftp://foo.test:8080', 'invalid://bad.test:4200', 'host:65536', 'alice:pass@proxy.test:443']) {
      await input('Proxy server', bad)
      await enter('Proxy server')
      checks['reject ' + bad] = calls.length === start && await ui(save + '.disabled && ' + control('Proxy server') + '.getAttribute("aria-invalid")==="true"')
    }
    await input('Proxy server', 'fail.test:1234')
    await enter('Proxy server')
    await until(() => ui('!!' + alert), 'proxy error')
    checks.proxyUnchanged = (await state()).settings.proxy.mode === 'direct' && await ui('!' + alert + '.textContent.includes("private proxy details") && !' + save + '.disabled')
    await image('proxyFailure', 'Proxy server')
    await input('Proxy server', 'SOCKS://Host.test:1080')
    await ui(save + '.click()')
    await until(async () => (await state()).settings.proxy.server === 'socks5://host.test:1080', 'proxy save')
    await until(() => ui(save + '.disabled'), 'saved proxy')
    checks.proxyApplied = calls.at(-1).proxyRules === 'socks5://host.test:1080' && await ui('!' + alert)
    await act('settings.update', { proxy: { mode: 'system', server: '' } })
    await until(() => ui('!' + control('Proxy server')), 'second-view change')
    checks.proxyExternal = await ui(control('Proxy') + '.value==="system"')
    await page.loadURL(base + 'privacy/security')
    await select('DNS provider', 'custom')
    const before = calls.length
    for (const bad of ['http://sample.test/', 'https://host.test/{?dns', 'https://{dns}.test/']) {
      await input('Custom DNS provider', bad)
      await enter('Custom DNS provider')
      checks['reject ' + bad] = calls.length === before && await ui(save + '.disabled && ' + control('Custom DNS provider') + '.getAttribute("aria-invalid")==="true"')
    }
    await input('Custom DNS provider', 'https://reject.test/dns-query')
    await enter('Custom DNS provider')
    await until(() => ui('!!' + alert), 'DNS failure')
    checks.dnsUnchanged = !(await state()).settings.secureDns.server && await ui('!' + alert + '.textContent.includes("private provider details")')
    await image('dnsFailure', 'Custom DNS provider')
    const custom = 'https://provider.test/dns-query{?dns}'
    await input('Custom DNS provider', custom)
    await enter('Custom DNS provider')
    await until(async () => (await state()).settings.secureDns.server === custom, 'DNS saved')
    checks.dnsApplied = calls.at(-1).secureDnsMode === 'secure' && calls.at(-1).secureDnsServers[0] === custom && await ui('!' + alert)
    await act('settings.update', { secureDns: { enabled: true, server: 'https://dns.google/dns-query{?dns}' } })
    await until(() => ui('!' + control('Custom DNS provider')), 'second-view DNS change')
    checks.dnsExternal = await ui(control('DNS provider') + '.value.includes("dns.google")')
    await select('DNS provider', '')
    checks.automatic = calls.at(-1).secureDnsMode === 'automatic' && !(await state()).settings.secureDns.server
    return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    for (const restore of undo.reverse()) restore()
  }
}
