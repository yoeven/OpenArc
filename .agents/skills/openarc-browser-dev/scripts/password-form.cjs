// Exercise the real isolated preload and browser-owned views. The production vault stays disabled.
const capture = require('./capture-view.cjs')
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Requires isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await act('state.get')).tabs).length) throw Error('Requires empty fixture')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (check, label) => {
    for (let i = 0; i < 140; i++) {
      const value = await check()
      if (value) return value
      await wait(30)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const snap = async (wc, name) => {
    await wait(250)
    req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await capture(wc))
  }
  const tabId = await act('tab.new', { url: 'openarc://browser-settings/autofill' })
  const wc = await waitForStartup('autofill settings', async () => {
    const page = webContents.fromId((await act('state.get')).tabs[tabId]?.webContentsId ?? -1)
    return page?.getURL().startsWith('openarc://browser-settings/autofill') && !page.isLoadingMainFrame() && page
  })
  const read = js => wc.executeJavaScript(js)
  const origin = 'https://login.example.test'
  const marker = req('node:crypto').randomUUID()
  const checks = {}
  const html = `<!doctype html><title>Generated login</title>
    <style>input,button{display:block;width:300px;margin:14px;padding:10px}</style>
    <form method=post onsubmit="event.preventDefault()">
      <input autocomplete=username type=email id=account><input autocomplete=current-password type=password id=secret><button id=submitLogin>Sign in</button>
    </form><input autocomplete=name id=contact>`
  await until(() => read("document.body.innerText.includes('Offer to save and update passwords') && document.body.innerText.includes('Suggest saved passwords')"), 'password preferences')
  await read("window.openarc.invoke('autofill.saveAddress', { name: 'Example', city: 'Sample' })")
  const session = wc.session
  session.protocol.handle('https', () => new Response(html, { headers: { 'Content-Type': 'text/html' } }))
  const click = async id => {
    const point = await read(`(() => {const r = document.getElementById('${id}').getBoundingClientRect(); return {x: r.x+10, y:r.y+10}})()`)
    for (const type of ['mousePressed', 'mouseReleased']) await wc.debugger.sendCommand('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 })
    await wait(60)
  }
  const fields = []
  let submitted = 0
  wc.ipc.on('autofill-field', (_event, field) => { if (field.field === 'password') fields.push(field.loginToken) })
  wc.ipc.on('openarc-login-submitted', (event, data) => {
    submitted++
    checks.typedLogin = checks.typedLogin !== false && event.senderFrame === wc.mainFrame && data.username === 'user@example.test' && data.password === marker
  })
  try {
    wc.debugger.attach()
    await wc.loadURL(origin + '/form')
    await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
    if (!await read('window.isSecureContext && location.origin === "' + origin + '" && !!document.getElementById("secret")')) throw Error('Expected synthetic HTTPS login')
    await click('account')
    checks.isolated = fields.length === 0
    // Opt this document into reporting requests to the test harness only. Main still rejects all vault operations.
    wc.send('page-settings', { passwordSuggestions: true, passwordOffers: true })
    await read('account.focus(); account.click()')
    await wait(80)
    checks.scriptClickIgnored = fields.length === 0
    await click('account')
    checks.username = fields.length === 1 && !!fields[0]
    await click('secret')
    checks.password = fields.length === 2 && fields[0] !== fields[1]
    wc.send('openarc-fill-password', origin, marker, 'user@example.test', fields[0])
    checks.stale = await read('!account.value && !secret.value')
    await click('secret')
    if (!fields[2]) throw Error('Missing trusted field token')
    // Simulate a verified selection. Never use the native owner check or Keychain.
    wc.send('openarc-fill-password', origin, marker, 'user@example.test', fields[2])
    await until(() => read('secret.value.length === 36 && account.value === "user@example.test"'), 'synthetic selection')
    checks.explicitFill = true
    await read('secret.value = ""; secret.focus()')
    await wc.debugger.sendCommand('Input.insertText', { text: marker })
    await read('document.forms[0].requestSubmit()')
    await wait(60)
    checks.scriptSubmitIgnored = submitted === 0
    await click('submitLogin')
    checks.singleRequest = submitted === 1
    await read('secret.value = ""; account.readOnly = true; account.value = "other@example.test"')
    await click('secret')
    const lockedToken = fields.at(-1)
    wc.send('openarc-fill-password', origin, marker, 'user@example.test', lockedToken)
    checks.lockedMismatch = lockedToken !== fields[2] && await read('!secret.value && account.value === "other@example.test"')
    await read('account.value = ""')
    const lockedCount = fields.length
    await click('secret')
    checks.emptyLocked = fields.length === lockedCount
    await read('account.value = "user@example.test"')
    await click('secret')
    wc.send('openarc-fill-password', origin, marker, 'user@example.test', fields.at(-1))
    checks.lockedMatch = await read('secret.value.length === 36 && account.readOnly && account.value === "user@example.test"')
    await read('secret.value = ""; secret.focus()')
    await wc.debugger.sendCommand('Input.insertText', { text: marker })
    await click('submitLogin')
    checks.lockedSave = submitted === 2 && checks.typedLogin
    await read('secret.value = ""; account.readOnly = false; account.insertAdjacentHTML("afterend", "<input type=email id=second>")')
    const prior = fields.length
    await click('secret')
    checks.ambiguousAccount = fields.length === prior
    await wc.debugger.sendCommand('Input.insertText', { text: marker })
    await click('submitLogin')
    checks.ambiguousSave = submitted === 2
    await read('second.remove()')
    await read('secret.value = ""; account.value = ""')
    const overlay = await until(() => webContents.getAllWebContents().find(w => w.getURL().includes('view=overlay')), 'overlay')
    for (const update of [false, true]) {
      const kind = update ? 'Update' : 'Save'
      await act('overlay.open', { kind: 'autofillSave', tabId, autofillSave: { kind: 'password', requestId: 'fixture-' + kind, host: origin, update, lines: [origin, 'user@example.test'] } })
      await until(() => overlay.executeJavaScript('document.body.innerText.includes("' + kind + ' this password?")'), kind + ' offer')
      checks[kind] = await overlay.executeJavaScript('document.body.innerText.includes("' + origin + '") && document.body.innerText.includes("Not Now")')
      await snap(overlay, 'password' + kind)
      await act('overlay.close')
      await wait(360)
    }
    // Warm the real autofill view using a non-sensitive address, then render synthetic password choices there.
    // The address is for the user to give. A page that clicks or types for itself must not open the list,
    // and a line that is only looked at must not reach the page.
    const asked = []
    wc.ipc.on('autofill-field', (_event, field) => { asked.push(field.field) })
    await read('contact.focus(); contact.click(); document.execCommand("insertText", false, "E"); contact.value')
    await wait(150)
    checks.scriptOpensNothing = !asked.length && await read('contact.value === "E"')
    await read('contact.value = ""; contact.insertAdjacentHTML("afterend", "<input autocomplete=address-level2 id=town placeholder=Town>")')
    await click('contact')
    const hud = await until(() => webContents.getAllWebContents().find(w => w.getURL().includes('hud=autofill')), 'HUD')
    await until(() => hud.executeJavaScript('document.body.innerText.includes("Example")'), 'HUD ready')
    await read(`window.changes = []; new MutationObserver(list => changes.push(...list.map(m => m.attributeName + "=" + m.target.getAttribute(m.attributeName)))).observe(document, { subtree: true, attributes: true }); 0`)
    const page = () => read('JSON.stringify([changes, contact.value, contact.placeholder, town.value, town.placeholder, contact.outerHTML + town.outerHTML])')
    const before = await page()
    await hud.executeJavaScript('window.openarc.invoke("autofill.hover", { index: 0 })')
    await until(() => hud.executeJavaScript('document.querySelector("button")?.style.background.includes("--oa-pill")'), 'hovered line')
    await wait(100)
    checks.hoverSendsNothing = await page() === before
    await hud.executeJavaScript('window.openarc.invoke("autofill.hover", { index: -1 })')
    for (const type of ['keyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
    await until(() => hud.executeJavaScript('document.querySelector("button")?.style.background.includes("--oa-pill")'), 'line chosen by key')
    await wait(100)
    checks.keySendsNothing = await page() === before
    for (const type of ['keyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
    checks.pickFills = await until(() => read('contact.value === "Example" && town.value === "Sample" && town.placeholder === "Town"'), 'picked address')
    await read('contact.value = ""; 0')
    await click('contact')
    hud.send('autofill', { kind: 'password', selected: -1, items: [{ kind: 'password', id: 'example', label: 'user@example.test', sublabel: 'login.example.test' }] })
    await until(() => hud.executeJavaScript('document.body.innerText.includes("Manage saved passwords")'), 'password list')
    checks.accountChoice = await hud.executeJavaScript('document.body.innerText.includes("user@example.test")')
    await snap(hud, 'passwordSuggestions')
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (!wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
    session.protocol.unhandle('https')
  }
}
