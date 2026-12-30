// Offline only. Use the real origin validation and preload with fake owner checks, dialogs, menu, vault and DOM.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const secretsOver = require('./secrets-fixture.cjs')
const nextTurn = secretsOver.settle
const ts = require('typescript')

function compile(name, globals = []) {
  const source = fs.readFileSync(path.resolve(__dirname, '../../../../src/' + name + '.ts'), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const run = new Function('exports', 'require', ...globals, js)
  return (deps, ...args) => {
    const exports = {}
    run(exports, id => {
      assert.ok(Object.hasOwn(deps, id), 'Unexpected dependency ' + id)
      return deps[id]
    }, ...args)
    return exports
  }
}

const { siteOrigin, KEYCHAIN_HELP, KEYCHAIN_LOCKED } = compile('main/passwordVault')({
  electron: {}, './secrets': { oneAtATime() {} }, './vaultIsolation': { isolatedTestVault: true }, 'node:crypto': {}, 'node:fs': {}, 'node:path': {}
})
const manager = compile('main/passwordManager', ['performance'])
const preload = compile('preload/autofill', ['performance', 'window', 'location', 'document', 'HTMLInputElement', 'HTMLFormElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'process'])
const origin = 'https://example.test:8443'
const profileId = 'second'
const marker = 'dummy-value'
const channel = 'openarc-fill-password'

function fixture({ isolatedTestVault = false } = {}) {
  const state = {
    current: true, now: 0, approved: true, answer: 1,
    dialogs: [], reasons: [], calls: [], sent: [], toasts: [],
    rows: [
      { id: 'a', origin, username: '' },
      { id: 'b', origin, username: 'A&B\u202e' },
      { id: 'c', origin: 'https://example.test', username: 'different port' }
    ]
  }
  const current = () => state.current
  const target = { parent: {}, profileId, name: 'Test Profile', current }
  const dialog = {
    async showMessageBox(parent, options) {
      state.dialogs.push({ parent, options })
      state.afterConfirm?.()
      return { response: state.answer }
    }
  }
  const nativeWindows = () => ({
    showPasswordEditor(id, title, caption, username, password, button, done) {
      state.editor = { title, username, password, button }
      state.afterEditor?.()
      done(state.cancelEdit ? null : username || 'new', password || marker)
      return true
    },
    authenticateOwner(reason, done) {
      state.reasons.push(reason)
      if (state.unavailable) return false
      if (state.verify) state.verify(done)
      else done(state.approved)
      return true
    }
  })
  const vault = {
    siteOrigin, KEYCHAIN_HELP, KEYCHAIN_LOCKED,
    hasPasswordVault: () => true,
    async compareLogin(profile, draft) {
      assert.equal(profile, profileId)
      const previous = state.rows.find(row => row.origin === draft.origin && row.username === draft.username)
      if (previous && draft.password === marker) return
      return { replacing: previous?.id }
    },
    async savePassword(profile, entry, replacing, wanted) {
      assert(wanted(), 'A save is still tied to its page')
      state.calls.push(['save', profile, entry, replacing])
      return { id: 'fresh', origin: entry.origin, username: entry.username }
    },
    async listPasswords(profile, site) {
      state.calls.push(['list', profile, site])
      if (state.locked) throw Error(marker)
      state.afterList?.()
      return state.rows.filter(row => !site || site === row.origin)
    },
    async removePassword(profile, id, wanted) {
      assert(wanted(), 'A removal is still tied to its page')
      state.calls.push(['remove', profile, id])
      return true
    },
    async fillSelectedPassword(profile, id, site, send) {
      state.calls.push(['fill', profile, id, site])
      state.beforeSend?.()
      if (state.rows.some(row => row.id === id && row.origin === site)) send(marker)
    }
  }
  const Menu = { buildFromTemplate: items => Object.assign(new EventEmitter(), { items }) }
  const api = manager({
    electron: { dialog, Menu }, './nativeWindows': { nativeWindows, nativeWindowId: () => 1 }, './passwordVault': vault,
    './vaultIsolation': { isolatedTestVault }
  }, { now: () => state.now })
  const frame = { ipc: new EventEmitter(), origin, url: origin + '/login', send: (...message) => state.sent.push(message) }
  const wc = Object.assign(new EventEmitter(), { mainFrame: frame, getURL: () => frame.url })
  const win = { popupMenu(menu) { state.menu = menu }, toast(message) { state.toasts.push(message) } }
  const choose = (from = frame) => api.choosePassword(win, wc, from, profileId, current)
  return { state, api, target, frame, wc, win, choose, vault }
}

async function checkManagement() {
  const { api, target, state } = fixture()
  for (const denied of [false, 1]) {
    state.approved = denied
    assert.deepEqual(await api.savedPasswords(target), { items: [], canceled: true })
    assert.equal(await api.forgetPassword(target, 'a'), false)
    assert.deepEqual([state.calls, state.dialogs], [[], []])
  }
  state.approved = true
  assert.deepEqual(await api.savedPasswords(target), { items: state.rows })
  assert.deepEqual(state.calls, [['list', profileId, undefined]])
  state.locked = true
  const locked = await api.savedPasswords(target)
  assert.ok(!locked.error.includes(marker))
  assert.match(locked.error, /Quit and reopen OpenArc, then choose Always Allow for “OpenArc Safe Storage”/)
  assert.deepEqual(locked.items, [])
  assert.equal(await api.forgetPassword(target, 'b'), false)
  state.locked = false
  state.afterList = () => { state.current = false }
  assert.deepEqual(await api.savedPasswords(target), { items: [], canceled: true })
  state.afterList = undefined
  state.current = true
  assert.equal(await api.forgetPassword(target, 'missing'), false)
  assert.equal(state.dialogs.length, 0)
  state.answer = 0
  assert.equal(await api.forgetPassword(target, 'a'), false)
  assert.equal(state.dialogs[0].parent, target.parent)
  assert.equal(state.dialogs[0].options.cancelId, state.dialogs[0].options.defaultId)
  state.answer = 1
  state.afterConfirm = () => { state.current = false }
  assert.equal(await api.forgetPassword(target, 'a'), false)
  state.current = true
  state.afterConfirm = undefined
  assert.equal(await api.forgetPassword(target, 'b'), true)
  assert.deepEqual(state.calls.filter(([action]) => action === 'remove'), [['remove', profileId, 'b']])
  const isolated = fixture({ isolatedTestVault: true })
  assert.deepEqual((await isolated.api.savedPasswords(isolated.target)).items, [])
  assert.equal(await isolated.api.forgetPassword(isolated.target, 'a'), false)
  await isolated.choose()
  assert.deepEqual([isolated.state.calls, isolated.state.dialogs, isolated.state.reasons], [[], [], []])
}

async function checkEditor() {
  for (const change of ['cancelEdit', 'stale', 'denied', 'isolated', 'add', 'edit', 'invalid']) {
    const { state, api, target } = fixture({ isolatedTestVault: change === 'isolated' })
    if (change === 'denied') state.approved = false
    if (change === 'cancelEdit') state.cancelEdit = true
    if (change === 'stale') state.afterEditor = () => { state.current = false }
    const result = await api.editPassword(target, change === 'edit' ? { id: 'b' } : { origin: change === 'invalid' ? 'http://example.test' : origin })
    assert.equal(!!result.item, ['add', 'edit'].includes(change), change)
    assert.ok(!JSON.stringify(result).includes(marker))
    assert.equal(state.calls.some(call => call[0] === 'save'), !!result.item)
    if (change === 'edit') assert.equal(state.calls.at(-1)[3], 'b')
    if (change === 'denied' || change === 'isolated') {
      assert.deepEqual(state.calls, [])
    }
  }
  for (const change of ['save', 'cancel', 'reload', 'wrongFrame']) {
    const { api, state, wc, frame, win, target } = fixture()
    if (change === 'cancel') state.answer = 0
    const pending = api.saveFieldPassword(win, wc, frame, profileId, target.name, target.current)
    await nextTurn()
    assert.deepEqual(state.sent, [['openarc-request-password-draft', origin]])
    if (change === 'reload') wc.emit('did-start-navigation')
    frame.ipc.emit('openarc-password-draft', { senderFrame: change === 'wrongFrame' ? {} : frame }, state.rows[1].username, marker)
    await pending
    assert.equal(frame.ipc.listenerCount('openarc-password-draft'), 0)
    assert.equal(state.calls.some(call => call[0] === 'save'), change === 'save')
    if (change === 'save') assert.equal(state.calls.at(-1)[3], 'b')
  }
}

async function checkChoice() {
  for (const change of ['child', 'wrongOrigin', 'http', 'inactive', 'denied', 'unavailable', 'reload', 'replaced', 'switched']) {
    const { choose, wc, frame, state, api, target } = fixture()
    if (change === 'wrongOrigin') frame.origin = 'https://other.test'
    if (change === 'http') {
      frame.origin = 'http://example.test'
      frame.url = frame.origin + '/'
    }
    if (change === 'inactive') state.current = false
    if (change === 'unavailable') state.unavailable = true
    let respond
    state.verify = done => { respond = done }
    const pending = choose(change === 'child' ? { ...frame } : frame)
    assert.deepEqual(state.calls, [], change)
    assert.equal(state.reasons.length, Number(['denied', 'unavailable', 'reload', 'replaced', 'switched'].includes(change)), change)
    if (respond) {
      assert.deepEqual(await api.savedPasswords(target), { items: [], canceled: true })
      if (change === 'reload') wc.emit('did-start-navigation')
      if (change === 'replaced') wc.mainFrame = { ...frame }
      if (change === 'switched') state.current = false
      respond(change !== 'denied')
    }
    await pending
    assert.deepEqual([state.calls, state.sent, state.menu], [[], [], undefined], change)
    assert.equal(wc.listenerCount('did-start-navigation'), 0, change)
  }
  for (const change of ['empty', 'locked', 'afterList', 'dismiss', 'expired', 'replaced', 'navigation', 'url', 'switched', 'removed', 'beforeSend', 'select']) {
    const { choose, wc, frame, state } = fixture()
    if (change === 'empty') state.rows = []
    if (change === 'locked') state.locked = true
    if (change === 'afterList') state.afterList = () => { state.current = false }
    const pending = choose()
    await nextTurn()
    assert.deepEqual(state.calls, [['list', profileId, origin]], change)
    assert.deepEqual(state.sent, [], change)
    if (['empty', 'locked', 'afterList'].includes(change)) {
      assert.equal(state.menu, undefined)
      assert.equal(state.toasts.length, Number(change !== 'afterList'))
      assert.ok(!state.toasts.join('').includes(marker))
    } else {
      const choices = state.menu.items.filter(item => item.click)
      assert.deepEqual(choices.map(item => item.label), ['No username', 'A&&B'])
      if (change === 'expired') state.now += 30000
      if (change === 'replaced') wc.mainFrame = { ...frame }
      if (change === 'navigation') wc.emit('did-start-navigation')
      if (change === 'url') frame.url += '#changed'
      if (change === 'switched') state.current = false
      if (change === 'removed') state.rows.splice(1, 1)
      if (change === 'beforeSend') state.beforeSend = () => { state.current = false }
      if (change !== 'dismiss') choices[1].click()
      state.menu.emit('menu-will-close')
    }
    await pending
    const selected = ['removed', 'beforeSend', 'select'].includes(change)
    assert.deepEqual(state.calls.slice(1), selected ? [['fill', profileId, 'b', origin]] : [], change)
    assert.deepEqual(state.sent, change === 'select' ? [[channel, origin, marker, state.rows[1].username]] : [], change)
    assert.equal(wc.listenerCount('did-start-navigation'), 0, change)
  }
}

function page({ top = true, secure = true, href = origin + '/login', settings } = {}) {
  const window = new EventEmitter()
  window.addEventListener = window.on
  window.top = top ? window : {}
  window.isSecureContext = secure
  const document = { visibilityState: 'visible', baseURI: href, forms: [] }
  window.navigator = { userActivation: { isActive: true } }
  window.crypto = require('node:crypto').webcrypto
  class Form { action = '/submit' }
  const ipcRenderer = new EventEmitter()
  const clock = { time: 0, now: () => clock.time }
  class Input {
    type = 'password'
    autocomplete = 'current-password'
    ownerDocument = document
    isConnected = true
    visible = true
    form = new Form()
    getAttribute(name) { return this[name] ?? null }
    getClientRects() { return [{}] }
    getBoundingClientRect() { return { x: 80, y: 100, width: 260, height: 30 } }
    events = []
    get value() { return this.text ?? '' }
    set value(text) { this.text = text }
    dispatchEvent(event) { this.events.push([event.type, event.bubbles]) }
    checkVisibility() { return this.visible }
  }
  preload({ electron: { ipcRenderer, webFrame: { getZoomFactor: () => 1 } }, './autofillPatterns': { AUTOFILL_PATTERNS: [] } }, clock, window, new URL(href), document, Input, Form, class {}, class {}, { isMainFrame: true }).provideAutofill(settings)
  const input = new Input()
  const context = (field = input, isTrusted = true) => window.emit('contextmenu', { isTrusted, composedPath: () => [field] })
  const fill = (site = origin) => ipcRenderer.emit(channel, {}, site, marker)
  return { input, other: new Input(), context, fill, window, document, clock, ipcRenderer }
}

function checkPreload() {
  for (const options of [{ top: false }, { secure: false }, { href: 'http://example.test/' }]) {
    assert.equal(page(options).ipcRenderer.listenerCount(channel), 0)
  }
  const login = page()
  const { input: password, other: user, ipcRenderer } = login
  user.type = 'email'
  user.autocomplete = 'username'
  user.form = password.form
  password.form.elements = [user, password]
  login.context()
  ipcRenderer.emit(channel, {}, origin, marker, 'example')
  assert.deepEqual([user.value, password.value], ['example', marker])
  const replies = []
  ipcRenderer.send = (...args) => replies.push(args)
  login.context()
  ipcRenderer.emit('openarc-request-password-draft', {}, origin)
  ipcRenderer.emit('openarc-request-password-draft', {}, origin)
  assert.deepEqual(replies, [['openarc-password-draft', 'example', marker], ['openarc-password-draft']])
  password.value = ''
  login.context()
  ipcRenderer.emit(channel, {}, origin, marker, 'another')
  assert.equal(password.value, '')
  user.value = ''
  user.dispatchEvent = () => { password.form.action = 'https://other.test/' }
  login.context()
  ipcRenderer.emit(channel, {}, origin, marker, 'example')
  assert.equal(password.value, '')
  const { input, other, context, fill, window, document, clock } = page()
  fill()
  context(input, false)
  fill()
  input.type = 'text'
  context()
  input.type = 'password'
  fill()
  assert.equal(input.value, '')
  for (const change of [
    { isConnected: false }, { ownerDocument: {} }, { type: 'text' }, { readOnly: true }, { disabled: true },
    { visible: false }, { autocomplete: 'section-test new-password' }, { autocomplete: 'one-time-code' },
    { form: { action: 'https://example.test/submit' } }, { value: 'typed' }
  ]) {
    const { input, context, fill } = page()
    context()
    Object.assign(input, change)
    fill()
    assert.equal(input.value, change.value ?? '')
    assert.deepEqual(input.events, [])
  }
  context()
  window.emit('pagehide')
  fill()
  context()
  clock.time += 90000
  fill()
  context()
  document.visibilityState = 'hidden'
  fill()
  document.visibilityState = 'visible'
  context()
  fill('https://other.test')
  fill()
  context()
  context({ type: 'password' })
  fill()
  assert.deepEqual(input.events, [])
  context()
  context(other, false)
  fill()
  assert.equal(input.value, marker)
  assert.equal(other.value, '')
  input.value = ''
  fill()
  assert.equal(input.value, '')
  assert.deepEqual(input.events, [['input', true], ['change', true]])
}

const auto = compile('main/autofill', ['performance'])
function loginFixture(isolated = false) {
  const settings = { passwordOffers: true, passwordSuggestions: true }
  const { state, api, frame, wc, win, vault } = fixture({ isolatedTestVault: isolated })
  const { input, other, ipcRenderer, window, document } = page({ settings })
  document.activeElement = other
  other.type = 'email'
  other.autocomplete = 'username'
  other.form = input.form
  input.form.elements = [other, input]
  const ipcMain = new EventEmitter()
  const app = new EventEmitter()
  const event = { sender: wc, senderFrame: frame }
  ipcRenderer.send = (channel, ...args) => ipcMain.emit(channel, event, ...args)
  frame.send = (channel, ...args) => ipcRenderer.emit(channel, {}, ...args)
  frame.top = frame
  frame.isDestroyed = () => false
  wc.session = { isPersistent: () => true }
  wc.isDestroyed = () => false
  wc.focus = () => {}
  wc.id = 1
  const tab = { id: 'tab', profileId }
  const view = Object.assign(new EventEmitter(), { webContents: wc, getVisible: () => true, getBounds: () => ({ x: 0, y: 0, width: 600, height: 600 }) })
  Object.assign(win, {
    kind: 'main',
    win: { isDestroyed: () => false, isFocused: () => true, getContentBounds: view.getBounds },
    focusedTabId: () => tab.id, canPromptFor: () => true, overlayKind: () => state.overlay?.kind,
    showAutofill(rect, popup) { state.popup = popup },
    openOverlay(contents) { state.overlay = contents },
    showingRequest: (kind, id) => id === state.overlay?.autofillSave.requestId,
    closeOverlay() { state.overlay = undefined }
  })
  const manager = auto({
    electron: { ipcMain, app }, 'node:fs': {}, 'node:path': {}, '@shared/autofill': {}, './extapi/core': {},
    './browserSettings': { overrideListeners: new Set() },
    './store': { store: { state: { settings } }, uid: require('node:crypto').randomUUID },
    './tabs': { tabs: { tabForWebContents: () => tab, get: () => tab, view: () => view } },
    './passwordManager': api, './passwordVault': vault, './secrets': secretsOver({}), './vaultIsolation': { isolatedTestVault: isolated },
    './windows': { windows: { forTab: () => win } }
  }, { now: () => state.now })
  manager.setupAutofill()
  app.emit('web-contents-created', {}, wc)
  return {
    state, settings, tab, win, wc, frame, input, other, window,
    click: () => window.emit('click', { target: other, isTrusted: true, composedPath: () => [other] }),
    pick: index => manager.autofillPick(win, index),
    submit(password, trusted = true, gesture = true) {
      input.value = password
      window.listeners('input')[0]({ target: input, isTrusted: trusted })
      if (gesture) window.listeners('keydown')[0]({ target: input, key: 'Enter', isTrusted: true })
      window.listeners('submit')[0]({ target: input.form, isTrusted: true })
    },
    respond: answer => manager.respondToAutofillSave(win, state.overlay.autofillSave.requestId, answer)
  }
}

async function checkOffers() {
  for (const change of ['add', 'update', 'unchanged', 'child', 'switched', 'optOut', 'untrusted', 'script', 'inactive', 'insecure', 'cancel', 'denied', 'isolated', 'incognito']) {
    const { state, settings, tab, win, frame, input, other, window, submit, respond } = loginFixture(change === 'isolated')
    other.value = change === 'update' || change === 'unchanged' ? state.rows[1].username : 'new'
    if (change === 'incognito') win.kind = 'incognito'
    if (change === 'child') frame.origin = 'https://different.test'
    if (change === 'optOut') settings.passwordOffers = false
    if (change === 'inactive') window.navigator.userActivation.isActive = false
    if (change === 'insecure') input.form.action = 'http://example.test'
    if (change === 'denied') state.approved = false
    submit(change === 'unchanged' ? marker : marker + '2', change !== 'untrusted', change !== 'script')
    await nextTurn()
    assert.equal(!!state.overlay, ['add', 'update', 'cancel', 'denied', 'switched'].includes(change), change)
    if (!state.overlay) continue
    assert.equal(state.overlay.autofillSave.update, change === 'update')
    assert(!JSON.stringify(state.overlay).includes(marker))
    assert.deepEqual(state.calls, [])
    if (change === 'switched') tab.profileId = 'default'
    respond(change !== 'cancel')
    await nextTurn()
    assert.equal(state.calls.some(call => call[0] === 'save'), ['add', 'update'].includes(change), change)
    if (change === 'update') assert.equal(state.calls.at(-1)[3], 'b')
  }
  // Signing in often ends on another host. The offer keeps the site the form was sent from.
  for (const change of ['redirect', 'chain', 'late', 'insecure', 'certError', 'switched', 'anotherTab', 'incognito', 'cancel']) {
    const { state, tab, win, wc, frame, other, submit, respond } = loginFixture()
    const go = (site, at) => {
      state.now = at
      Object.assign(frame, { origin: site, url: site + '/home' })
      wc.emit('did-navigate')
    }
    other.value = 'new'
    submit(marker + '2')
    if (change === 'certError') tab.certError = true
    go(change === 'insecure' ? 'http://app.example.test' : 'https://app.example.test', change === 'late' ? 10001 : 2000)
    // The page moved on while the saved logins were being read. The offer still knows it was a redirect.
    assert(!state.overlay)
    await nextTurn()
    assert.equal(!!state.overlay, !['late', 'insecure', 'certError'].includes(change), change)
    if (!state.overlay) continue
    if (change === 'chain') {
      go('https://second.example.test', 4000)
      assert.ok(state.overlay)
      go('https://third.example.test', 20000)
      assert.ok(!state.overlay, 'A later navigation must close the offer')
      continue
    }
    assert.equal(state.overlay.autofillSave.host, origin)
    assert.equal(state.overlay.autofillSave.lines[0], origin)
    if (change === 'switched') tab.profileId = 'default'
    if (change === 'anotherTab') win.focusedTabId = () => 'other'
    if (change === 'incognito') win.kind = 'incognito'
    respond(change !== 'cancel')
    await nextTurn()
    assert.deepEqual(state.calls, change === 'redirect' ? [['save', profileId, { origin, username: 'new', password: marker + '2' }, undefined]] : [], change)
  }
  for (const change of ['fill', 'denied', 'optOut', 'isolated', 'inactive', 'replaced', 'moved', 'stale']) {
    const { state, settings, tab, input, other, frame, click, pick } = loginFixture(change === 'isolated')
    if (change === 'optOut') settings.passwordSuggestions = false
    if (change === 'inactive') tab.certError = true
    click()
    assert.deepEqual(state.calls, [])
    assert.equal(!!state.popup, !['isolated', 'optOut', 'inactive'].includes(change), change)
    if (!state.popup) continue
    assert.equal(state.popup.items[0].id, 'unlock')
    state.approved = change !== 'denied'
    pick(0)
    await nextTurn()
    assert.equal(input.value, '')
    if (change === 'denied') {
      assert(!state.popup)
      continue
    }
    assert.equal(state.popup.items.length, 2)
    assert(!JSON.stringify(state.popup).includes(marker))
    if (change === 'replaced') state.rows = []
    if (change === 'moved') tab.profileId = 'other'
    if (change === 'stale') frame.url += '?moved'
    pick(1)
    await nextTurn()
    assert.equal(input.value, change === 'fill' ? marker : '', change)
    assert.equal(other.value, change === 'fill' ? state.rows[1].username : '', change)
  }
}

async function run() {
  await checkOffers()
  await checkManagement()
  await checkEditor()
  await checkChoice()
  checkPreload()
  console.log('Synthetic password management, verified selection and trusted field checks passed')
}

const watchdog = setTimeout(() => { throw Error('Password manager fixture stalled') }, 10000)
run().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => clearTimeout(watchdog))
