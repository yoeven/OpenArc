// Standalone synthetic requests. No real windows, Keychain calls, Touch ID prompts, vault reads or writes.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const ts = require('typescript')
const secretsOver = require('./secrets-fixture.cjs')
const { settle } = secretsOver

let sequence = 0
const next = () => String(++sequence)
const state = {
  settings: { confirmProfileMove: true, passkeysEnabled: true, autofillAddresses: true },
  spaces: [{ id: 'target', profileId: 'other' }], tabs: {}
}
const bounds = () => ({ x: 0, y: 0, width: 900, height: 600 })
const tabs = { get: id => state.tabs[id], tabForWebContents: wc => state.tabs[wc.id], view: id => pages.get(id)?.view }
const pages = new Map()
const accounts = ['alpha', 'beta'].map(id => ({ id, profileId: 'main', rpId: 'example.test', encrypted: true, userName: id }))
const ipcMain = new EventEmitter()
const touch = []
const pipReplies = []
let written
const mocks = {
  electron: {
    app: Object.assign(new EventEmitter(), { getPath: () => '/mock' }), ipcMain,
    safeStorage: { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value), decryptString: bytes => bytes.toString() },
    systemPreferences: {
      canPromptTouchID: () => true,
      promptTouchID: () => new Promise(resolve => touch.push(resolve))
    }
  },
  'node:fs': {
    existsSync: path => path.endsWith('passkeys.json'), readFileSync: () => JSON.stringify(accounts),
    mkdirSync() {}, writeFileSync(path, value) { written = JSON.parse(value) }, renameSync() {}
  },
  './store': { uid: next, store: { state, update: fn => fn(state), onChange() {} } },
  './tabs': { tabs },
  './pip': { pip: { isActive: id => id === 'one' } },
  './profiles': { respondToPermission: (...reply) => { pipReplies.push(reply) } },
  './displayCapture': { respondToScreenShare: (...reply) => { pipReplies.push(reply) } },
  './windows': { windows: { forTab: id => pages.get(id)?.win } },
  './browserSettings': { sessionOverrides: () => ({}), overrideListeners: new Set() }
}
mocks['./secrets'] = secretsOver(mocks.electron.safeStorage)
function load(path, extra = '') {
  const source = require('node:fs').readFileSync('src/' + path + '.ts', 'utf8') + '\n' + extra
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const exports = {}
  Function('exports', 'require', 'process', js)(exports, id => mocks[id] ?? (id.startsWith('node:') ? require(id) : {}), { platform: 'darwin', env: {} })
  return exports
}
mocks['@shared/overlays'] = load('shared/overlays')
mocks['@shared/autofill'] = load('shared/autofill')
mocks['./moveConfirm'] = load('main/moveConfirm')
mocks['./passwordVault'] = load('main/passwordVault')
const pass = mocks['./passkeys'] = load('main/passkeys', 'export { pending }')
const auto = mocks['./autofill'] = load('main/autofill', 'export { saves, vault }')
const { BrowserWindowController, windows } = load('main/windows')
windows.pageOwner = id => pages.get(id)?.win
const { handlers } = load('main/ipc', 'export { handlers }')
auto.setupAutofill()

function fixture(id) {
  const url = 'https://example.test/'
  const frame = { url, isDestroyed: () => false }
  const wc = Object.assign(new EventEmitter(), { id, session: { isPersistent: () => true }, mainFrame: frame, getURL: () => frame.url, isDestroyed: () => false })
  const sender = {}
  const win = {
    win: { isDestroyed: () => false, getContentBounds: bounds }, state: {}, overlay: { webContents: sender }, overlayAttached: true,
    showingRequest: BrowserWindowController.prototype.showingRequest,
    hasOverlayTarget: BrowserWindowController.prototype.hasOverlayTarget,
    dismissRequest: BrowserWindowController.prototype.dismissRequest,
    overlayKind() { return this.overlayState?.kind },
    isShowing: () => true, requests: [],
    focusedTabId: () => id, pageId: key => key,
    showAutofill() {},
    canPromptFor() { return !this.otherSpace },
    cancelOverlayPending: BrowserWindowController.prototype.cancelOverlayPending,
    dismissOrphanedOverlay: BrowserWindowController.prototype.dismissOrphanedOverlay,
    openOverlay(value) {
      BrowserWindowController.prototype.cancelOverlayPending.call(this, this.overlayState, value)
      this.overlayState = value
    },
    closeOverlay() { this.openOverlay(null) }
  }
  const tab = state.tabs[id] = { id, profileId: 'main' }
  const view = Object.assign(new EventEmitter(), { webContents: wc, getBounds: bounds, getVisible: () => true })
  pages.set(id, { win, wc, view })
  const send = (name, data, from = sender) => handlers[name](data, { win, sender: from })
  const get = () => pass.handlePasskeyGet(wc, frame, { rpId: 'example.test' })
  const create = () => pass.handlePasskeyCreate(wc, frame, { rp: { id: 'example.test' }, challenge: 'test', user: { id: 'one', name: 'Test' } })
  const move = () => mocks['./moveConfirm'].withProfileMove(win, [id], 'target', () => true)
  const offer = () => ipcMain.emit('autofill-submit', { sender: wc, senderFrame: frame }, [{ 'street-address': 'Test Street', 'address-level2': 'Example', 'postal-code': '12345' }])
  return { win, wc, tab, frame, send, get, create, move, offer }
}

async function checkAutofill() {
  const { win, wc, frame, tab } = fixture('checkout')
  const owner = pages.get(tab.id)
  mocks.electron.app.emit('web-contents-created', {}, wc)
  Object.assign(state.settings, { autofillCards: true, autofillCardAuth: true })
  const fills = []
  let decrypts = 0
  let focuses = 0
  const looked = []
  const decrypt = mocks.electron.safeStorage.decryptString
  mocks.electron.safeStorage.decryptString = bytes => {
    decrypts++
    return decrypt(bytes)
  }
  wc.focus = () => { focuses++ }
  frame.top = frame
  frame.send = (channel, payload) => {
    if (channel === 'autofill-fill') fills.push(payload)
    if (channel !== 'autofill-fill') looked.push(JSON.stringify(payload))
  }
  const child = { ...frame, parent: frame, url: 'https://payments.test/', processId: 7, routingId: 3 }
  const show = (field, senderFrame = frame) => ipcMain.emit('autofill-field', { sender: wc, senderFrame }, { field, rect: { x: 40, y: 60, width: 200, height: 24 }, top: true })
  const answer = async value => {
    touch.shift()(value)
    await settle()
  }
  for (const change of ['disabled', 'deleted', 'edited', 'profile', 'window', 'space', 'detach', 'frame', 'navigation', 'sameUrl', 'childReload', 'crash', 'replacedPage', 'newField', 'overlay', 'certificate', 'denied', 'success']) {
    const card = { id: next(), profileId: 'main', name: 'Fixture', last4: '0000', expMonth: 1, expYear: 2099, nickname: '', network: 'card', number: Buffer.from('fixture').toString('base64'), encrypted: true, useCount: 0 }
    auto.vault().cards.push(card)
    show('cc-number', change === 'childReload' ? child : frame)
    auto.autofillPick(win, 0)
    assert.equal(touch.length, 1, change)
    assert.equal(decrypts, 0, change)
    if (change === 'disabled') state.settings.autofillCards = false
    if (change === 'deleted') await auto.deleteCard(card.id)
    if (change === 'edited') await auto.saveCard({ id: card.id, profileId: 'main', expMonth: 2, expYear: 2099 })
    if (change === 'profile') tab.profileId = 'other'
    if (change === 'window') pages.set(tab.id, { ...owner, win: {} })
    if (change === 'space') win.otherSpace = true
    if (change === 'detach') auto.dismissFieldSuggestions(win, tab.id)
    if (change === 'frame') frame.detached = true
    if (change === 'navigation') frame.url = 'https://elsewhere.test/'
    if (change === 'sameUrl') wc.emit('did-navigate')
    if (change === 'childReload') wc.emit('did-frame-navigate', {}, child.url, 200, 'OK', false, child.processId, child.routingId)
    if (change === 'crash') wc.emit('render-process-gone')
    if (change === 'replacedPage') pages.set(tab.id, { ...owner, view: { webContents: { ...wc, id: 'replacement' } } })
    if (change === 'newField') show('cc-name')
    if (change === 'overlay') win.openOverlay({ kind: 'commandBar' })
    if (change === 'certificate') tab.certError = true
    if (change === 'success') {
      show('cc-number', child)
      auto.autofillPick(win, 0)
      assert.equal(touch.length, 2)
      await answer()
      assert.equal(decrypts, 0, 'old verification cannot fill the new form')
      wc.emit('did-frame-navigate', {}, child.url, 200, 'OK', false, child.processId, child.routingId + 1)
    }
    await answer(change === 'denied' ? Promise.reject(Error('Cancelled')) : undefined)
    const expected = Number(change === 'success')
    assert.equal(decrypts, expected, change)
    assert.equal(fills.length, expected, change)
    assert.equal(focuses, expected, change)
    assert.equal(card.useCount, expected, change)
    await auto.deleteCard(card.id)
    state.settings.autofillCards = true
    tab.profileId = 'main'
    delete tab.certError
    pages.set(tab.id, owner)
    win.closeOverlay()
    win.otherSpace = false
    frame.detached = false
    frame.url = 'https://example.test/'
  }
  assert.equal(fills[0]['cc-number'][0], 'fixture')
  mocks.electron.safeStorage.decryptString = decrypt
  const address = await auto.saveAddress({ profileId: 'main', name: 'Fixture' })
  show('name')
  show('name')
  assert.equal(owner.view.listenerCount('bounds-changed'), 1)
  auto.dismissFieldSuggestions(win, 'other-tab')
  assert.equal(owner.view.listenerCount('bounds-changed'), 1)
  owner.view.emit('bounds-changed')
  auto.autofillPick(win, 0)
  assert.equal(fills.length, 1, 'moving the page dismisses its old suggestions')
  for (const action of ['hover', 'pick', 'success']) {
    show('name')
    state.settings.autofillAddresses = action === 'success'
    if (action !== 'pick') auto.autofillHover(win, 0)
    auto.autofillPick(win, 0)
    assert.equal(fills.length, 1 + Number(action === 'success'), action)
    state.settings.autofillAddresses = true
  }
  assert(looked.length && looked.every(text => /^\{"open":(true|false),"selected":-?\d+\}$/.test(text)), 'a line that is only looked at sends no saved value')
  await auto.deleteAddress(address.id)

  // With a locked Keychain, picking or saving a card must say what to do instead of closing with no result.
  const { safeStorage } = mocks.electron
  const available = safeStorage.isEncryptionAvailable
  const toasts = []
  win.toast = message => toasts.push(message)
  safeStorage.isEncryptionAvailable = () => false
  safeStorage.decryptString = () => { throw Error('Synthetic Keychain refusal') }
  state.settings.autofillCardAuth = false
  const filled = fills.length
  auto.vault().cards.push({ id: 'locked', profileId: 'main', name: 'Fixture', last4: '0000', expMonth: 1, expYear: 2099, nickname: '', network: 'card', number: 'AAAA', encrypted: true, useCount: 0 })
  show('cc-number')
  auto.autofillPick(win, 0)
  await settle()
  assert.equal(fills.length, filled)
  assert.match(toasts[0], /Keychain item\. Quit and reopen OpenArc, then choose Always Allow/)
  ipcMain.emit('autofill-submit', { sender: wc, senderFrame: frame }, [{ 'cc-number': '4111111111111111', 'cc-exp': '12/2099' }])
  await settle()
  auto.respondToAutofillSave(win, win.overlayState.autofillSave.requestId, true)
  await settle()
  assert.deepEqual(toasts, [toasts[0], toasts[0]])
  assert.deepEqual(auto.vault().cards.map(card => card.id), ['locked'])
  Object.assign(safeStorage, { isEncryptionAvailable: available, decryptString: decrypt })
}

async function run() {
  const a = fixture('one')
  const b = fixture('two')
  const testOwner = BrowserWindowController.prototype.canPromptFor
  const visible = { ...a.win, shownTabIds: () => ['one'] }
  assert(testOwner.call(visible, 'one'))
  a.tab.crashed = true
  assert.equal(testOwner.call(visible, 'one'), false)
  visible.state.peekTabId = 'one'
  assert.equal(testOwner.call(visible, 'one'), false)
  delete visible.state.peekTabId
  delete a.tab.crashed
  // A manual Document PiP can stay active when another window claims its Favorite.
  const childRequest = kind => ({ kind, tabId: a.tab.id, permission: { requestId: kind, fromDocumentPip: true } })
  a.win.openOverlay(childRequest('screenShare'))
  a.win.requests.push(childRequest('permission'))
  a.win.otherSpace = true
  a.win.dismissOrphanedOverlay()
  assert(a.win.showingRequest('screenShare', 'screenShare'), 'A Space change keeps the detached opener in its window')
  assert.equal(a.win.requests.length, 1)
  pages.get(a.wc.id).win = b.win
  assert(!a.win.showingRequest('screenShare', 'screenShare'), 'The old window cannot act on a transferred opener')
  a.win.dismissOrphanedOverlay()
  assert.equal(a.win.overlayState, null)
  assert.equal(a.win.requests.length, 0)
  a.send('screenShare.respond', { requestId: 'screenShare', sourceId: 'late' })
  a.send('permission.respond', { requestId: 'permission', allow: true, remember: true })
  assert.deepEqual(pipReplies, [['permission', false, false], ['screenShare', null]])
  pages.get(a.wc.id).win = a.win
  a.win.otherSpace = false
  const first = a.move()
  const other = b.move()
  const old = a.win.overlayState.moveRequestId
  const approve = { requestId: old, ok: true, dontAsk: true }
  b.send('tab.answerMove', approve)
  a.send('tab.answerMove', approve, {})
  assert.equal(a.win.overlayState.moveRequestId, old)
  const replacement = a.move()
  assert.equal(await first, false)
  a.send('tab.answerMove', approve)
  a.send('overlay.dismissRequest', { requestId: old })
  a.send('overlay.dismissRequest', { requestId: a.win.overlayState.moveRequestId }, {})
  assert.equal(state.settings.confirmProfileMove, true)
  b.win.closeOverlay()
  assert.equal(await other, false)
  a.send('tab.answerMove', { requestId: a.win.overlayState.moveRequestId, ok: true })
  assert.equal(await replacement, true)

  const navigated = a.move()
  a.tab.url = 'https://other.example.test/new'
  a.send('tab.answerMove', { requestId: a.win.overlayState.moveRequestId, ok: true, dontAsk: true })
  assert.equal(await navigated, false)
  assert.equal(state.settings.confirmProfileMove, true)

  const aGet = a.get()
  const bGet = b.get()
  await settle()
  const requestId = b.win.overlayState.passkey.requestId
  const data = { requestId, action: 'approve', credentialId: 'beta' }
  a.send('passkey.respond', data)
  b.send('passkey.respond', data, {})
  assert.equal(touch.length, 0)
  a.send('overlay.dismissRequest', { requestId: a.win.overlayState.passkey.requestId })
  assert.equal((await aGet).ok, false)
  assert.equal(pass.pending.size, 1)
  // Stub only the final signing operation to observe the selected credential.
  pass.pending.get(requestId).onApprove = (_wanted, id) => ({ ok: true, data: { id } })
  const result = b.send('passkey.respond', data)
  b.send('passkey.respond', data)
  await settle()
  assert.equal(touch.length, 1)
  touch.shift()()
  await result
  assert.equal((await bGet).data.id, 'beta')

  const unknown = a.get()
  await settle()
  await a.send('passkey.respond', { ...data, requestId: a.win.overlayState.passkey.requestId, credentialId: 'not-offered' })
  assert.equal((await unknown).ok, false)
  assert.equal(touch.length, 0)
  for (const change of ['cancel', 'space', 'origin', 'navigation', 'profile', 'move', 'setting', 'abort', 'deleted']) {
    const ask = a.get()
    await settle()
    const requestId = a.win.overlayState.passkey.requestId
    const response = a.send('passkey.respond', { ...data, requestId })
    await settle()
    assert.equal(touch.length, 1, change)
    if (change === 'cancel') a.win.closeOverlay()
    if (change === 'space') {
      a.win.otherSpace = true
      a.win.dismissOrphanedOverlay()
      assert.equal(a.win.overlayState, null)
      a.win.otherSpace = false
    }
    if (change === 'origin') a.frame.url = 'https://changed.test/'
    if (change === 'navigation') pass.cancelPasskeyRequests(a.wc)
    if (change === 'profile') a.tab.profileId = 'other'
    if (change === 'move') pages.get(a.wc.id).win = b.win
    if (change === 'setting') state.settings.passkeysEnabled = false
    if (change === 'abort') pass.abortPasskeyRequest(a.wc)
    if (change === 'deleted') await pass.deletePasskey('beta')
    touch.shift()()
    await response
    assert.equal(pass.pending.size, 0, change)
    assert.equal((await ask).ok, false, change)
    assert.equal(a.win.overlayState, null, change)
    a.frame.url = 'https://example.test/'
    a.tab.profileId = 'main'
    pages.get(a.wc.id).win = a.win
    state.settings.passkeysEnabled = true
  }

  // Touch ID can pass while the Keychain key stays locked. Trying Touch ID again cannot help then.
  const { safeStorage } = mocks.electron
  const { encryptString, decryptString } = safeStorage
  safeStorage.encryptString = safeStorage.decryptString = () => { throw Error('Synthetic Keychain refusal') }
  for (const [ask, action, text] of [[a.get(), 'open', 'alpha'], [null, 'save']]) {
    const request = ask ?? a.create()
    await settle()
    const response = a.send('passkey.respond', { requestId: a.win.overlayState.passkey.requestId, action: 'approve', credentialId: text })
    await settle()
    touch.shift()()
    await response
    assert.equal(a.win.overlayState.passkey.error, `OpenArc couldn’t ${action} this passkey. Quit and reopen OpenArc, then choose Always Allow for “OpenArc Safe Storage”.`)
    a.win.closeOverlay()
    assert.equal((await request).ok, false)
  }
  Object.assign(safeStorage, { encryptString, decryptString })

  const inc = fixture('private')
  inc.win.kind = 'incognito'
  inc.wc.session.isPersistent = () => false
  const initial = written
  for (const [owner, action] of [[inc, 'approve'], [inc, undefined], [inc, 'cancel'], [a, 'saveInIncognito']]) {
    const ask = owner.create()
    await settle()
    const { requestId, incognito } = owner.win.overlayState.passkey
    assert.equal(incognito, owner === inc)
    await owner.send('passkey.respond', { requestId, action })
    assert.equal((await ask).ok, false)
    assert.equal(touch.length, 0)
    assert.equal(written, initial)
  }
  const creation = inc.create()
  await settle()
  const saving = inc.send('passkey.respond', { requestId: inc.win.overlayState.passkey.requestId, action: 'saveInIncognito' })
  await settle()
  assert.equal(written, initial)
  touch.shift()()
  await saving
  const { data: { id } } = await creation
  const entry = () => written.find(item => item.id === id)
  assert.equal(entry().signCount, 0)
  for (const owner of [inc, a]) {
    const signIn = owner.get()
    await settle()
    const confirm = owner.send('passkey.respond', { requestId: owner.win.overlayState.passkey.requestId, action: 'approve', credentialId: id })
    await settle()
    touch.shift()()
    await confirm
    assert.equal((await signIn).data.id, id)
    assert.equal(entry().signCount, owner === inc ? 1 : 2)
    assert.equal(entry().lastUsedAt === null, owner === inc)
  }
  a.offer()
  assert.equal(a.win.overlayState.kind, 'autofillSave')
  a.win.otherSpace = true
  a.win.dismissOrphanedOverlay()
  assert.equal(a.win.overlayState, null)
  assert.equal(auto.saves.size, 0)
  a.win.otherSpace = false
  inc.offer()
  assert.equal(inc.win.overlayState, null)
  a.offer()
  const save = { requestId: a.win.overlayState.autofillSave.requestId, save: true }
  b.offer()
  const sibling = b.win.overlayState.autofillSave.requestId
  b.send('autofill.respondSave', save)
  a.send('autofill.respondSave', save, {})
  assert.equal(auto.listAddresses('main').length, 0)
  a.offer()
  a.send('overlay.dismissRequest', save)
  await new Promise(resolve => setTimeout(resolve, 310))
  assert.notEqual(a.win.overlayState.autofillSave.requestId, save.requestId)
  a.send('overlay.dismissRequest', save)
  a.send('autofill.respondSave', save)
  assert.equal(auto.listAddresses('main').length, 0)
  state.settings.autofillAddresses = false
  a.send('autofill.respondSave', { ...save, requestId: a.win.overlayState.autofillSave.requestId })
  assert.equal(auto.listAddresses('main').length, 0)
  state.settings.autofillAddresses = true
  assert.equal(b.win.overlayState.autofillSave.requestId, sibling)
  b.send('autofill.respondSave', { ...save, requestId: sibling })
  await settle()
  assert.equal(auto.listAddresses('main').length, 1)
  await auto.deleteAddress(auto.listAddresses('main')[0].id)
  a.offer()
  a.offer()
  a.win.openOverlay({ kind: 'permission', permission: { requestId: 'camera' } })
  await new Promise(resolve => setTimeout(resolve, 310))
  assert.equal(a.win.overlayState.permission.requestId, 'camera')
  assert.equal(auto.saves.size, 0)
  await checkAutofill()
  console.log('Move, passkey and autofill requests belong to one displayed dialog and source')
}
const timeout = setTimeout(() => assert.fail('Unresolved consent request'), 5000)
run().catch(error => { console.error(error); process.exitCode = 1 }).finally(() => clearTimeout(timeout))
