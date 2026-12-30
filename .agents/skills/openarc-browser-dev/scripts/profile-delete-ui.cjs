// Fresh isolated development profile only. Uses inert synthetic records, never Touch ID or the keychain.
module.exports = async (req, dir) => {
  const { app, session, webContents } = req('electron')
  const { existsSync, readFileSync, writeFileSync } = req('node:fs')
  const { join } = req('node:path')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires disposable development profile')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (initial.profiles.length !== 1 || initial.spaces.length !== 1 || Object.keys(initial.tabs).length) throw Error('Requires empty profile')
  const root = app.getPath('userData')
  const checks = {}
  const until = async (fn, label) => {
    for (let i = 0; i < 120; i++) {
      const result = await fn()
      if (result) return result
      await new Promise(done => setTimeout(done, 50))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const keyId = await invoke('profile.new', { name: 'Protected fixture' })
  const deleteId = await invoke('profile.new', { name: 'Disposable fixture' })
  await invoke('space.new', { name: 'Protected fixture', profileId: keyId })
  await invoke('space.activate', { spaceId: initial.spaces[0].id })
  const seed = (file, data) => writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: 'wx' })
  const read = file => JSON.parse(readFileSync(file, 'utf8'))
  const passkeys = join(root, 'passkeys.json')
  const autofill = join(root, 'autofill.json')
  const site = join(root, 'Profiles', deleteId, 'site-permissions.json')
  seed(passkeys, [{ id: 'test', profileId: keyId, rpId: 'example.test', userName: 'fixture', encrypted: true, createdAt: Date.now() }])
  seed(autofill, { addresses: [keyId, deleteId].map(profileId => ({ id: profileId, profileId, name: 'Test' })), cards: [] })
  seed(site, { 'https://example.test': { geolocation: 'allow' } })
  const pageId = await invoke('tab.new', { url: 'openarc://settings/#profiles' })
  const wc = await until(async () => webContents.fromId((await state()).tabs[pageId]?.webContentsId ?? -1), 'settings tab')
  wc.setBackgroundThrottling(false)
  const run = code => wc.executeJavaScript(code)
  const deleteButton = 'document.querySelector(\'button[aria-label="Delete Profile"]\')'
  await until(() => !wc.isLoading() && run('!!' + deleteButton), 'profile buttons')
  const sheet = 'document.querySelector(\'dialog[open][aria-label="Delete Profile"]\')'
  const row = name => '[...document.querySelectorAll("button[aria-pressed]")].find(el=>el.textContent.startsWith(' + JSON.stringify(name) + '))'
  const choose = async name => {
    const button = row(name)
    await run(button + '.click()')
    await until(() => run(button + '?.getAttribute("aria-pressed")==="true"'), name)
  }
  const select = async name => {
    await choose(name)
    await run(deleteButton + '.click()')
    await until(() => run(sheet + '?.innerText.includes(' + JSON.stringify(name) + ')'), 'profile delete confirmation')
  }
  const press = async label => run('[...' + sheet + '.querySelectorAll("button")].find(b=>b.textContent.trim()===' + JSON.stringify(label) + ').click()')
  const input = 'document.querySelector(\'input[aria-label="Profile name"]\')'
  await run('document.querySelector(\'button[aria-label="New Profile"]\').click()')
  await until(() => run('document.activeElement === ' + input), 'create input')
  await run(`(() => {
    const field = ${input}
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'Clearing fixture')
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  // The inactive desktop fixture has no OS keyboard focus, so synthesize focusout before the row click.
  await run(input + '.dispatchEvent(new FocusEvent("focusout", {bubbles:true})); ' + row('Protected fixture') + '.click()')
  await until(() => run('!!' + row('Clearing fixture')), 'new profile row')
  checks.createKeepsSelection = await run(row('Protected fixture') + '.getAttribute("aria-pressed")==="true"')
  const clearId = (await state()).profiles.find(p => p.name === 'Clearing fixture').id
  const clearing = session.fromPartition('persist:profile-' + clearId)
  const clear = clearing.clearCache
  let resume
  const pause = new Promise(resolve => { resume = resolve })
  let started = false
  clearing.clearCache = async () => {
    started = true
    await clear.call(clearing)
    await pause
  }
  const clearDialog = 'document.querySelector(\'dialog[open][aria-label="Clear Browsing Data"]\')'
  const button = label => '[...document.querySelectorAll("button")].find(b=>b.textContent.trim()===' + JSON.stringify(label) + ')'
  const openClear = async name => {
    await choose(name)
    await run(button('Clear Browsing Data') + '.click()')
    await until(() => run(clearDialog + '?.innerText.includes(' + JSON.stringify(name) + ')'), 'clear data for ' + name)
  }
  try {
    await openClear('Clearing fixture')
    await run('document.querySelector(\'[role="checkbox"][aria-label="Cached files"][aria-checked="false"]\')?.click()')
    await run(button('Clear Data') + '.click()')
    await until(() => started, 'pending cache cleanup')
    clearing.clearCache = clear
    await invoke('profile.delete', { profileId: clearId })
    await until(() => run('!' + clearDialog), 'profile removed elsewhere')
    await openClear('Protected fixture')
  } finally {
    clearing.clearCache = clear
    resume()
  }
  await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
  checks.keptClear = await run(clearDialog + '?.innerText.includes("Protected fixture")')
  if (!checks.keptClear) throw Error('A late clear dismissed a different profile’s sheet')
  await run(clearDialog + '.querySelector("button:not([role=checkbox])").click()')
  await until(() => run('!' + clearDialog), 'cancel clear')
  await select('Disposable fixture')
  checks.disclosure = await run(sheet + '.innerText.includes("payment cards") && ' + sheet + '.innerText.includes("Downloaded files stay")')
  checks.cancelFocused = await run('document.activeElement.textContent.trim() === "Cancel"')
  if (dir) writeFileSync(join(dir, 'profile-delete.png'), await require('./capture-view.cjs')(wc))
  await press('Cancel')
  await until(() => run('!' + sheet), 'cancel')
  checks.cancelPreserved = existsSync(site) && (await state()).profiles.some(p => p.id === deleteId)
  await select('Disposable fixture')
  // The profile disappears before Chromium finishes cleaning its partition. Open another sheet during that interval.
  const target = session.fromPartition('persist:profile-' + deleteId)
  const clearCache = target.clearCache
  let release
  const gate = new Promise(resolve => { release = resolve })
  target.clearCache = async () => {
    await clearCache.call(target)
    await gate
    throw Error('Simulated late cleanup failure')
  }
  try {
    await press('Delete')
    await until(async () => !(await state()).profiles.some(p => p.id === deleteId) && !existsSync(site) && await run('!' + sheet), 'profile removal')
    checks.keptOther = read(passkeys)[0].profileId === keyId && read(autofill).addresses.length === 1 && read(autofill).addresses[0].profileId === keyId
    checks.recovery = !read(join(root, 'state.json.bak')).profiles.some(p => p.id === deleteId)
    await select('Protected fixture')
    await press('Delete')
    await until(() => run(sheet + '?.innerText.includes("Manage Passkeys")'), 'passkey guard')
  } finally {
    target.clearCache = clearCache
    release()
  }
  await until(() => run('document.body.textContent.includes("Restart OpenArc to retry cleanup")'), 'late cleanup notice')
  checks.keptSelection = await run('document.querySelector(\'button[aria-pressed="true"]\')?.textContent.startsWith("Protected fixture")')
  checks.keptSheet = await run(sheet + '?.innerText.includes("Manage Passkeys")')
  if (!checks.keptSelection || !checks.keptSheet) throw Error('Late profile cleanup reset the subsequent profile or dismissed its sheet')
  checks.protected = (await state()).profiles.some(p => p.id === keyId) && read(passkeys).length === 1
  if (dir) writeFileSync(join(dir, 'profile-delete-blocked.png'), await require('./capture-view.cjs')(wc))
  await press('Manage Passkeys')
  const managed = await until(async () => Object.values((await state()).tabs).find(t => t.url.startsWith('openarc://browser-settings/autofill')), 'passkey management')
  checks.manageProfile = managed.profileId === keyId
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
