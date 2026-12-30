// Synthetic metadata only. Never open a real vault, touch the keychain or request Touch ID.
module.exports = async (require) => {
  const { app, webContents } = require('electron')
  const { join } = require('node:path')
  const { writeFileSync } = require('node:fs')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('must isolate')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke(shell, 'state.get')
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('must start blank')
  const profileId = initial.profiles[0].id
  const other = await invoke(shell, 'profile.new', { name: 'Other' })
  const seed = (name, data) => writeFileSync(join(app.getPath('userData'), name), JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  const records = [profileId, other].map((id, i) => ({ id: 'item' + i, profileId: id, encrypted: true, createdAt: Date.now(), name: 'Sample' }))
  seed('passkeys.json', records.map(r => ({ ...r, rpId: 'example.test', userName: r.id })))
  seed('autofill.json', { addresses: records, cards: records.map(r => ({ ...r, last4: '0000' })) })
  const until = async test => {
    for (let i = 0; i < 100; i++) {
      const found = await test()
      if (found) return found
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out waiting for settings')
  }
  const open = async win => {
    const tabId = await invoke(win, 'tab.new', { url: 'openarc://browser-settings/autofill' })
    return until(async () => {
      const wc = webContents.fromId((await invoke(win, 'state.get')).tabs[tabId]?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getURL().startsWith('openarc://') &&
        await wc.executeJavaScript('document.querySelector("main")?.innerText.includes("Autofill and passwords")') && wc
    })
  }
  const checks = {}
  const first = await open(shell)
  checks.unsubscribeReturnsNothing = await first.executeJavaScript('window.openarc.on("statePatch", () => {})() === undefined')
  await invoke(shell, 'space.new', { name: 'Other', profileId: other })
  const second = await open(shell)
  await invoke(shell, 'app.newWindow', { incognito: true })
  const inc = await until(() => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()))
  const priv = await open(inc)
  checks.privateNotice = await priv.executeJavaScript('document.body.innerText.includes("Open a regular window")')
  for (const [list, remove] of [['passkey.list', 'passkey.delete'], ['autofill.addresses', 'autofill.deleteAddress'], ['autofill.cards', 'autofill.deleteCard']]) {
    const read = (wc, id) => invoke(wc, list, { profileId: id })
    const own = async (wc, id) => {
      const rows = await read(wc)
      return rows.length === 1 && rows[0].profileId === id
    }
    checks[list + '.owner'] = await own(first, profileId) && await own(second, other)
    checks[list + '.foreign'] = !(await read(second, profileId)).length
    checks[list + '.private'] = !(await read(priv)).length && !(await read(priv, profileId)).length
    for (const wc of [second, priv]) await invoke(wc, remove, { id: 'item0' })
    checks[remove + '.protected'] = await own(first, profileId)
    await invoke(second, remove, { id: 'item1' })
    checks[remove + '.allowed'] = !(await read(second)).length
  }
  await invoke(priv, 'autofill.saveAddress', { profileId, name: 'Private' })
  await invoke(second, 'autofill.saveAddress', { id: 'item0', name: 'Foreign' })
  const addresses = await invoke(first, 'autofill.addresses', {})
  checks.editsProtected = addresses.length === 1 && addresses[0].name === 'Sample'
  await invoke(first, 'autofill.saveAddress', { id: 'item0', profileId, name: 'Edited' })
  checks.editAllowed = (await invoke(first, 'autofill.addresses', {}))[0]?.name === 'Edited'
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
