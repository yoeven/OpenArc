// Exercise the actual session handlers with synthetic Electron events, no browser or native requests.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const sourceApi = {}
const compile = file => ts.transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const intervals = new Set()
Function('exports', 'setInterval', 'clearInterval', compile('src/main/permissionSource.ts'))(sourceApi, check => {
  const timer = { check, unref() {} }
  intervals.add(timer)
  return timer
}, timer => intervals.delete(timer))
const source = readFileSync('src/main/profiles.ts', 'utf8') + '\nexport { setupPermissions, setupRestrictedFiles, ruleWatchers, pendingPermissions }'
const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
const urls = {}
const urlHelpers = ts.transpileModule(readFileSync('src/shared/urls.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } })
Function('exports', urlHelpers.outputText)(urls)
const storageAccess = {}
Function('exports', 'require', compile('src/shared/storageAccess.ts'))(storageAccess, key => key === './urls' ? urls : {})
const origin = 'https://fixture.invalid'
const session = {
  isPersistent: () => true,
  setCertificateVerifyProc() {},
  setDisplayMediaRequestHandler() {},
  setPermissionCheckHandler(check) { this.check = check },
  setPermissionRequestHandler(request) { this.request = request }
}
const wc = Object.assign(new EventEmitter(), { session, id: 1, mainFrame: { origin, frames: [], isDestroyed: () => false }, isDestroyed: () => false, isCrashed: () => false, getURL: () => origin, send() {} })
const dismissed = new Set()
let shown, next = 0
const win = {
  id: 1,
  win: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => false },
  isShowing: () => true,
  canPromptFor: () => true,
  openOverlay: state => { shown = state.permission },
  dismissRequest: id => dismissed.add(id),
  focusedPaneRect: () => ({ x: 0, y: 0 })
}
const blocked = new Set()
const notificationChanges = []
let networkCheck
const mocks = {
  './webNotifications': { refreshWebNotifications(target, mode, change) { notificationChanges.push({ target, mode, change }) } },
  './permissionSource': sourceApi,
  './pip': { pip: { documentOpenerId: () => undefined } },
  '@shared/urls': urls,
  '@shared/storageAccess': storageAccess,
  electron: { app: { getApplicationNameForProtocol: () => 'Test Mail' }, webContents: { getAllWebContents: () => [wc] } },
  'node:fs': { writeFileSync() {}, renameSync() {}, rmSync() {} },
  './devices': { setupDeviceChoosers() {} },
  './certificateExceptions': { forgetCertificateExceptions() {} },
  './tabs': { tabs: { tabForWebContents: () => ({ id: 'tab' }), allWebContents: () => [wc] } },
  './windows': { windows: { pageOwner: () => null, forTab: () => win, all: () => [] } },
  './store': { uid: () => String(++next) },
  './systemAccess': { systemTarget: () => undefined, systemAccessStatus: target => mocks['./systemAccess'].systemPermissionState(target) },
  './browserSettings': { cookieBlockingAtLaunch: () => false, embeddedCookieMode: () => 'allow', permissionBlockedByDefault: type => blocked.has(type) },
  './embeddedStorage': { revokeDocumentStorage() {} },
  './privateCookies': { refreshPrivateCookies() {}, grantPrivateCookies() {} },
  './networkAccess': { networkPermission: () => 'local-network' },
  './requestHub': { requestHub: () => ({ set(_, name, handler) { if (name === 'local-network') networkCheck = handler } }) }
}
const api = {}
Function('exports', 'require', outputText)(api, key => mocks[key] ?? (key.startsWith('node:') ? require(key) : {}))
api.setupPermissions(session)
const exact = { filePath: '/fixture/file.txt', fileAccessType: 'readable', isDirectory: false }
const dropped = (changes = {}, site = origin) => session.check(null, 'fileSystem', site, { ...exact, ...changes })
assert.equal(dropped(), false)
const listeners = wc.listenerCount('did-navigate')
for (let n = 0; n < 3; n++) api.recordDroppedFiles(wc, [exact.filePath])
assert.equal(wc.listenerCount('did-navigate'), listeners + 1)
assert.equal(dropped(), true)
assert.equal(dropped({}, origin + '.other'), false)
assert.equal(dropped({ fileAccessType: 'writable' }), false)
assert.equal(dropped({ filePath: exact.filePath + '.tmp' }), false)
assert.equal(dropped({ isDirectory: true }), false)
assert.equal(dropped({ isDirectory: undefined }), false)
wc.session = { ...session }
assert.equal(dropped(), false)
wc.session = session
wc.emit('did-navigate')
assert.equal(dropped(), false)
assert.equal(wc.listenerCount('did-navigate'), listeners)
api.recordDroppedFiles(wc, [exact.filePath])
blocked.add('fileSystem')
api.broadcastPermissionStates(session)
blocked.clear()
assert.equal(dropped(), false)
api.recordDroppedFiles(wc, [exact.filePath])
wc.emit('render-process-gone')
assert.equal(dropped(), false)
assert.equal(wc.listenerCount('did-navigate'), listeners)
const defs = readFileSync('node_modules/electron/electron.d.ts', 'utf8')
const names = name => defs.split(name + '(handler: ((webContents: ')[1].split('permission: ')[1].split(',')[0].split(' | ').map(s => s.slice(1, -1))
const all = names('setPermissionRequestHandler')
assert.deepEqual(all, names('setPermissionCheckHandler'))
assert.equal(all.length, 46)
// This matrix submits only first-party requests. Paired requests run in storage-pair and cookie-grant.
const defaults = ['storage-access', 'screen-wake-lock', 'background-sync', 'mediaKeySystem', 'sensors', 'payment-handler']
const automatic = ['fullscreen', 'pointerLock', 'keyboardLock', 'speaker-selection', 'clipboard-sanitized-write', 'display-capture']
const unavailable = ['top-level-storage-access', 'unknown', 'background-fetch', 'deprecated-sync-clipboard-read', 'system-wake-lock', 'periodic-background-sync', 'web-printing', 'web-app-installation', 'nfc', 'smart-card']
const devices = ['hid', 'usb', 'serial']
const request = (key, extra = {}, allow = false) => {
  shown = undefined
  const answers = []
  session.request(wc, key, result => answers.push(result), { requestingUrl: origin + '/', isMainFrame: true, mediaTypes: ['video'], externalURL: 'mailto:test@example.invalid', ...extra })
  if (shown) {
    assert.equal(shown.origin, extra.requestingUrl || origin)
    api.respondToPermission(shown.requestId, allow, allow)
    api.respondToPermission(shown.requestId, !allow, true)
  }
  assert.equal(answers.length, 1, key)
  return answers[0]
}
for (const key of all) {
  assert.equal(request(key), [...automatic, ...defaults].includes(key), key)
  const shouldAsk = ![...automatic, ...defaults, ...unavailable, ...devices].includes(key)
  assert.equal(!!shown, shouldAsk, key)
  if (shouldAsk || defaults.includes(key) || devices.includes(key)) {
    blocked.add(key === 'media' ? 'camera' : key)
    if (key !== 'openExternal') {
      assert.equal(request(key), false, key)
      assert.equal(shown, undefined, key)
      assert.equal(session.check(wc, key, origin, { mediaType: 'video' }), false, key)
    }
    blocked.clear()
  }
}
{
  // A child document or a borrowed call page can ask for media after its window switched tabs.
  const { windows } = mocks['./windows']
  const { forTab, pageOwner } = windows
  const { pip } = mocks['./pip']
  const { documentOpenerId } = pip
  const { tabs } = mocks['./tabs']
  tabs.get = id => ({ id })
  pip.documentOpenerId = () => 'opener'
  windows.pageOwner = id => id === 'opener' ? win : null
  windows.forTab = () => ({ ...win, openOverlay() { throw Error('Unrelated window') } })
  assert.equal(request('media'), false)
  assert.equal(shown?.fromDocumentPip, true, 'Child media prompt belongs to the opener window')
  pip.documentOpenerId = documentOpenerId
  windows.pageOwner = id => id === 'tab' ? win : null
  assert.equal(request('media'), false)
  assert.equal(shown?.fromDocumentPip, false, 'A borrowed page keeps its window and still needs canPromptFor')
  windows.pageOwner = () => ({ ...win, canPromptFor: () => false })
  assert.equal(request('media'), false)
  assert.equal(shown, undefined, 'A remembered owner alone cannot authorize a hidden page to prompt')
  Object.assign(windows, { forTab, pageOwner })
  delete tabs.get
}
for (const readOnly of [true, false]) {
  assert.equal(request('fileSystem', { filePath: '/fixture/selection', isDirectory: true, fileAccessType: readOnly ? 'readable' : 'writable' }, true), true)
  assert.deepEqual(shown.file, { name: 'selection', directory: true, readOnly })
  assert.equal(api.getSitePermissions(origin, session).fileSystem, undefined)
}
const pending = (key, extra = {}) => {
  shown = undefined
  const answers = []
  session.request(wc, key, result => answers.push(result), { requestingUrl: origin, isMainFrame: true, ...extra })
  assert.ok(shown, key)
  const id = shown.requestId
  return (allow, remember, expected) => {
    api.respondToPermission(id, allow, remember)
    assert.deepEqual(answers, [expected], key)
  }
}
const camera = () => pending('media', { mediaTypes: ['video'] })
const both = () => pending('media', { mediaTypes: ['video', 'audio'] })
const saved = () => api.getSitePermissions(origin, session)
const set = (key, value) => api.setSitePermission(origin, key, value, session)
const cameraAllowed = () => session.check(wc, 'media', origin, { mediaType: 'video' })
for (const mediaTypes of [undefined, [], ['screen'], ['video', 'unknown'], 'audio']) {
  assert.equal(request('media', { mediaTypes }, true), false, 'Unclassified media must not receive a device grant')
  assert.equal(shown, undefined)
}
assert.deepEqual(saved(), {})
const hiddenCamera = camera()
win.canPromptFor = () => false
hiddenCamera(true, true, false)
assert.equal(saved().camera, undefined)
assert.equal(request('media', { mediaTypes: ['video'] }, true), false)
assert.equal(shown, undefined)
win.canPromptFor = () => true
camera()(true, false, true)
blocked.add('microphone')
assert.equal(cameraAllowed(), true)
blocked.add('camera')
assert.equal(cameraAllowed(), false)
assert.equal(request('media', { mediaTypes: ['audio', 'video'] }), false)
assert.equal(request('display-capture', { mediaTypes: ['audio', 'video'] }), true, 'Device blocks must still let the request reach the share picker')
assert.equal(shown, undefined)
api.broadcastPermissionStates(session)
blocked.delete('camera')
api.broadcastPermissionStates(session)
assert.equal(cameraAllowed(), false, 'unblocking by default must not revive a temporary grant')
blocked.add('camera')
assert.equal(request('media'), false)
assert.equal(shown, undefined)
set('camera', 'allow')
assert.equal(cameraAllowed(), true)
blocked.clear()
set('camera', 'ask')
const first = camera()
const queued = both()
first(false, true, false)
queued(true, true, false)
assert.deepEqual(saved(), { camera: 'block' })
set('camera', 'allow')
const microphoneOnly = both()
set('camera', 'ask')
microphoneOnly(true, true, false)
assert.deepEqual(saved(), {})
const deniedByDefault = camera()
blocked.add('camera')
deniedByDefault(true, true, false)
assert.deepEqual(saved(), {})
blocked.clear()
const alreadyAllowed = camera()
set('camera', 'allow')
alreadyAllowed(false, true, false)
assert.deepEqual(saved(), { camera: 'allow' })
api.permitExternalLaunch(wc)
const external = pending('openExternal', { externalURL: 'mailto:test@example.invalid' })
set('openExternal:mailto', 'block')
external(true, true, false)
assert.equal(saved()['openExternal:mailto'], 'block')
const mail = { externalURL: 'mailto:test@example.invalid' }
const launch = (args = mail, allow = true) => {
  api.permitExternalLaunch(wc)
  return request('openExternal', args, allow)
}
assert.equal(launch(), false)
assert.equal(shown, undefined)
set('openExternal:mailto', 'ask')
assert.equal(launch(), true)
assert.equal(shown.external.application, 'Test Mail')
assert.equal(shown.external.canRemember, true)
assert.equal(saved()['openExternal:mailto'], 'allow')
assert.equal(request('openExternal', mail, true), false)
assert.equal(launch(), true)
assert.equal(shown, undefined)
assert.equal(launch({ externalURL: 'tel:12345' }, false), false)
assert.equal(shown.permission, 'openExternal:tel')
assert.equal(saved()['openExternal:tel'], undefined)
win.win.isMinimized = () => true
assert.equal(launch(), false)
win.win.isMinimized = () => false
assert.equal(launch({ requestingUrl: 'https://different.invalid/' }), false)
for (const target of ['applescript:', 'file:///test', 'openarc://history', 'a:test', 'about:blank', 'local+example://app', 'custom://name:secret@host/', 'bad syntax']) {
  assert.equal(launch({ externalURL: target }), false, target)
  assert.equal(shown, undefined)
}
set('openExternal:mailto', 'ask')
api.permitExternalLaunch(wc)
const changed = pending('openExternal', mail)
api.permitExternalLaunch(wc)
assert.equal(request('openExternal', mail, true), false)
mocks.electron.app.getApplicationNameForProtocol = () => 'Replacement'
changed(true, true, false)
assert.equal(saved()['openExternal:mailto'], undefined)
mocks.electron.app.getApplicationNameForProtocol = () => ''
assert.equal(launch(), false)
assert.equal(shown, undefined)
mocks.electron.app.getApplicationNameForProtocol = () => 'Receiver'
const frame = { origin: 'http://insecure.invalid', isDestroyed: () => false, top: wc.mainFrame }
wc.mainFrame.framesInSubtree = [wc.mainFrame, frame]
const nested = { ...mail, isMainFrame: false, requestingUrl: frame.origin }
assert.equal(launch(nested), true)
assert.equal(shown.external.canRemember, false)
assert.equal(api.getSitePermissions(frame.origin, session)['openExternal:mailto'], undefined)
api.setSitePermission(frame.origin, 'openExternal:mailto', 'allow', session)
assert.equal(api.getSitePermissions(frame.origin, session)['openExternal:mailto'], undefined)
api.permitExternalLaunch(wc)
const detached = pending('openExternal', nested)
frame.detached = true
detached(true, true, false)
for (const text of ['site:example.org', 'localhost:3000', '12:00', 'javascript:alert(1)', 'chrome://settings', 'applescript://test', 'inurl:login']) {
  assert.equal(urls.isExternalAddress(text), false, text)
}
for (const text of ['tel:123', 'mailto:fixture@example.invalid', 'custom+app://test', 'webcal://fixture.invalid']) {
  assert.equal(urls.isExternalAddress(text), true, text)
  assert.equal(urls.normalizeInput(text, 'google'), text)
}
const noListeners = () => {
  assert.equal(intervals.size, 0)
  assert.equal(api.ruleWatchers.get(session)?.size ?? 0, 0)
  for (const name of ['did-start-navigation', 'did-navigate', 'render-process-gone', 'destroyed']) assert.equal(wc.listenerCount(name), 0, name)
}
const childOrigin = 'https://nested.invalid'
const storageRefreshes = []
const child = {
  origin: childOrigin, top: wc.mainFrame, parent: wc.mainFrame, url: childOrigin + '/one', isDestroyed: () => false,
  send(...args) { storageRefreshes.push([this.url, ...args]) }
}
const sibling = { ...child, url: childOrigin + '/two' }
wc.mainFrame.framesInSubtree = [wc.mainFrame, child, sibling]
const media = { mediaTypes: ['video'], isMainFrame: false, requestingUrl: child.url }
set('camera', 'ask')
noListeners()
assert.equal(request('media', { ...media, requestingUrl: childOrigin }), false)
assert.equal(shown, undefined)
sibling.url = child.url
assert.equal(request('media', media), false)
assert.equal(shown, undefined)
assert.equal(request('mediaKeySystem', media), true)
sibling.url = childOrigin + '/two'
const childCamera = () => pending('media', media)
const navigate = (frame, isSameDocument = false) => wc.emit('did-start-navigation', { frame, isMainFrame: frame === wc.mainFrame, isSameDocument })
const nestedRequest = childCamera()
const nestedId = shown.requestId
const mainRequest = camera()
navigate(sibling)
navigate(child, true)
assert(!dismissed.has(nestedId))
navigate(child)
assert(dismissed.has(nestedId))
nestedRequest(true, true, false)
mainRequest(false, false, false)
assert.deepEqual(api.getSitePermissions(childOrigin, session), {})
noListeners()
const removed = childCamera()
const removedId = shown.requestId
child.detached = true
for (const timer of intervals) timer.check()
assert(dismissed.has(removedId))
removed(true, true, false)
child.detached = false
noListeners()
const childConsent = childCamera()
child.top = null
childConsent(true, true, false)
child.top = wc.mainFrame
assert.deepEqual(api.getSitePermissions(childOrigin, session), {})
noListeners()
const storm = Array.from({ length: 64 }, (_, i) => i % 2 ? childCamera() : camera())
for (const name of ['did-start-navigation', 'render-process-gone', 'destroyed']) assert.equal(wc.listenerCount(name), 1)
assert.equal(intervals.size, 1)
wc.emit('render-process-gone')
for (const retry of storm) retry(true, true, false)
assert.deepEqual(api.getSitePermissions(childOrigin, session), {})
assert.equal(saved().camera, undefined)
noListeners()
camera()(true, false, true)
childCamera()(true, false, true)
assert(cameraAllowed())
assert(session.check(wc, 'media', childOrigin, { mediaType: 'video' }))
assert.equal(wc.listenerCount('destroyed'), 1)
const interrupted = pending('clipboard-read')
const interruptedId = shown.requestId
const download = () => wc.emit('did-start-navigation', { frame: wc.mainFrame, isMainFrame: true, isSameDocument: false, url: childOrigin + '/download' })
download()
assert(dismissed.has(interruptedId))
interrupted(true, true, false)
assert(cameraAllowed())
wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', childOrigin + '/download', true)
assert(session.check(wc, 'media', childOrigin, { mediaType: 'video' }))
wc.emit('did-navigate', {}, origin + '/same-site')
assert(cameraAllowed())
wc.emit('did-navigate', {}, 'https://redirect.invalid')
assert(!cameraAllowed())
assert(!session.check(wc, 'media', childOrigin, { mediaType: 'video' }))
noListeners()
// A permission check may precede the did-navigate listener when the old iframe's origin becomes the top site.
childCamera()(true, false, true)
wc.mainFrame.origin = childOrigin
assert(!session.check(wc, 'media', childOrigin, { mediaType: 'video' }))
wc.mainFrame.origin = origin
assert(!session.check(wc, 'media', childOrigin, { mediaType: 'video' }))
noListeners()
camera()(true, false, true)
wc.mainFrame.origin = 'null'
wc.emit('did-navigate', {}, origin + '/sandboxed')
wc.mainFrame.origin = origin
assert(!cameraAllowed())
noListeners()
for (const event of ['render-process-gone', 'destroyed']) {
  camera()(true, false, true)
  download()
  wc.emit(event)
  assert(!cameraAllowed())
  noListeners()
}

async function extensionConsent() {
  const core = {}, extensionApi = {}
  const extension = { id: 'test', permissions: new Set(['proxy', 'contentSettings', 'fontSettings', 'privacy', 'accessibilityFeatures.modify']) }
  const other = { id: 'other', permissions: new Set(['proxy']) }
  let current = extension, content, proxy, privacy, accessChanged, overrides, rules, animation, enabled = true, writes = 0
  const savedControl = value => ({ extensionId: extension.id, value })
  const settings = {
    'proxy.settings': [{ extensionId: other.id, value: { mode: 'auto_detect' } }, savedControl({ mode: 'direct' })],
    'fontSettings.defaultFontSize': [savedControl(24)],
    'privacy.services.searchSuggestEnabled': [savedControl(false)],
    'privacy.network.networkPredictionEnabled': [savedControl(false)],
    'privacy.websites.thirdPartyCookiesAllowed': [savedControl(true)],
    'accessibilityFeatures.animationPolicy': [savedControl('none')]
  }
  const data = { test: { camera: [{ primary: '<all_urls>', setting: 'allow' }], microphone: [{ primary: '*://*/*', secondary: '<all_urls>', setting: 'allow' }] } }
  const fixtures = {
    electron: { ...mocks.electron, screen: new EventEmitter(), app: new EventEmitter() },
    '../profiles': api,
    '../pushNetwork': { pushNetworkReady: () => true },
    '../browserSettings': { ...mocks['./browserSettings'], cookiePreferenceListeners: new WeakMap(), cookieBlockingAtLaunch: () => true, setSessionOverrides: async (_ses, value) => { overrides = value } },
    '../requestHub': mocks['./requestHub'],
    '../siteContent': { setContentRules(_ses, _source, value) { rules = value } },
    './core': core
  }
  for (const [name, exports] of [['core', core], ['system', extensionApi]]) {
    Function('exports', 'require', compile('src/main/extapi/' + name + '.ts'))(exports, key => fixtures[key] ?? {})
  }
  const hints = new EventEmitter()
  session.on = hints.on.bind(hints)
  session.off = hints.off.bind(hints)
  const preconnected = []
  session.preconnect = hint => preconnected.push(hint.url)
  session.extensions = new EventEmitter()
  session.cookies = new EventEmitter()
  wc.setImageAnimationPolicy = value => { animation = value }
  const displayChanges = []
  const setup = (name, cleanup, ses = Object.assign(new EventEmitter(), { extensions: new EventEmitter(), cookies: new EventEmitter() })) => extensionApi.setupSystem({
    ses,
    send: (_owner, event) => { if (event === 'system.display.onDisplayChanged') displayChanges.push(name) },
    extension: id => id === other.id ? other : enabled && id === current.id ? current : undefined,
    has: (owner, permission) => owner.permissions.has(permission),
    onAccessChanged: callback => { accessChanged = callback },
    file: (file, initial) => file === 'extension-content-settings.json' ? { data, save: () => writes++ } : { data: file === 'extension-settings.json' ? settings : initial, save() {} },
    track: (set, value) => {
      set.add(value)
      cleanup.push(() => set.delete(value))
    },
    handleUnder: (prefix, handler) => {
      if (prefix === 'contentSettings.') content = handler
      if (prefix === 'proxy.settings.') proxy = handler
      if (prefix === 'privacy.') privacy = handler
    },
    handle() {}, onForget() {}, onListen() {}, onDispose: dispose => cleanup.push(dispose)
  }, {})
  const cleanup = []
  setup('first', cleanup, session)
  const control = (key, setting, primaryPattern = '<all_urls>', secondaryPattern) =>
    content({ extension }, key + (setting ? '.set' : '.clear'), { setting, primaryPattern, secondaryPattern })
  const get = async key => (await content({ extension }, key + '.get', { primaryUrl: origin })).setting
  const peer = { session, mainFrame: wc.mainFrame, isDestroyed: () => false, isCrashed: () => false }
  assert.deepEqual(await privacy({ extension }, 'websites.thirdPartyCookiesAllowed.get'), { value: false, levelOfControl: 'not_controllable' })
  await assert.rejects(privacy({ extension }, 'websites.thirdPartyCookiesAllowed.set', { value: true }), /Third-party cookies are blocked/)
  const state = (name, tab = wc) => api.permissionStates(origin, tab)[name]
  const system = mocks['./systemAccess']
  const calls = []
  system.systemTarget = key => ['camera', 'microphone', 'notifications'].includes(key) ? key : key === 'geolocation' ? 'location' : undefined
  system.systemPermissionState = () => 'granted'
  system.checkSystemAccess = async targets => { calls.push(targets) }
  const start = (key, mediaTypes) => {
    const answers = []
    shown = undefined
    session.request(wc, key, value => answers.push(value), { requestingUrl: origin, isMainFrame: true, mediaTypes })
    return answers
  }
  const respond = async (answers, allow, remember, expected) => {
    api.respondToPermission(shown.requestId, allow, remember)
    await new Promise(setImmediate)
    assert.deepEqual(answers, [expected])
  }
  // A shared setting can invalidate a displayed question before anyone clicks it.
  const clipboard = start('clipboard-read')
  const clipboardId = shown.requestId
  set('clipboard-read', 'block')
  assert.deepEqual(clipboard, [false])
  assert(dismissed.has(clipboardId))
  set('clipboard-read', 'ask')
  api.respondToPermission(clipboardId, true, true)
  assert.deepEqual(clipboard, [false])
  assert.deepEqual(saved(), {})
  noListeners()
  for (const change of ['site', 'default', 'previous grant']) {
    if (change === 'previous grant') set('camera', 'allow')
    const answers = start('media', change === 'previous grant' ? ['video', 'audio'] : ['video'])
    const id = shown.requestId
    assert.equal(shown.permission, change === 'previous grant' ? 'microphone' : 'camera')
    api.setSitePermission('https://unrelated.invalid', 'camera', 'block', session)
    assert.deepEqual(answers, [])
    assert(!dismissed.has(id))
    if (change === 'default') {
      blocked.add('camera')
      api.broadcastPermissionStates(session)
      blocked.clear()
    } else set('camera', change === 'site' ? 'block' : 'ask')
    assert.deepEqual(answers, [false], change)
    assert(dismissed.has(id))
    set('camera', 'ask')
    api.respondToPermission(id, true, true)
    assert.deepEqual(answers, [false])
    assert.deepEqual(saved(), {})
    noListeners()
  }
  api.setSitePermission('https://unrelated.invalid', 'camera', 'ask', session)
  const alreadyGranted = start('media', ['video'])
  const beforeGrant = shown.requestId
  set('camera', 'allow')
  assert.deepEqual(alreadyGranted, [])
  assert(!dismissed.has(beforeGrant))
  api.respondToPermission(beforeGrant, false, true)
  assert.deepEqual(alreadyGranted, [false])
  assert.deepEqual(saved(), { camera: 'allow' })
  set('camera', 'ask')
  noListeners()
  assert.deepEqual(calls, [])
  for (const key of ['camera', 'microphone']) {
    assert.equal(await get(key), 'ask')
    assert.equal(state(key), 'prompt')
    for (const pattern of ['<all_urls>', '*://*/*', '*://*:*/*']) {
      for (const secondary of [undefined, '<all_urls>', '*://*/*']) {
        await assert.rejects(control(key, 'allow', pattern, secondary), { message: "'allow' is not supported as the default setting of " + key + '.' })
      }
    }
    await assert.rejects(control(key, 'allow', '<all_urls>', origin + '/*'), /Embedded patterns/)
  }
  assert.equal(writes, 0)
  await control('camera', 'block')
  await control('camera', 'allow', origin + '/*')
  await control('camera', 'block', '*://*:*/*')
  assert.equal(await get('camera'), 'allow')
  assert(cameraAllowed())
  assert(!session.check(wc, 'media', childOrigin, { mediaType: 'video' }))
  await control('camera')
  await control('microphone')
  set('camera+microphone', 'block')
  assert.equal(await get('camera'), 'block')
  assert.equal(await get('microphone'), 'block')
  set('camera+microphone', 'ask')
  set('camera', 'block')
  blocked.add('camera')
  await control('camera', 'ask')
  assert.equal(await get('camera'), 'ask')
  assert.equal(state('camera'), 'prompt')
  const mixed = start('media', ['video', 'audio'])
  assert.equal(shown.permission, 'camera+microphone')
  await respond(mixed, true, true, true)
  assert.deepEqual(calls.pop(), ['camera', 'microphone'])
  assert.deepEqual(saved(), { camera: 'block', microphone: 'allow' })
  assert(cameraAllowed())
  assert.equal(state('camera'), 'granted')
  assert.equal(state('camera', peer), 'prompt')
  assert.equal(state('microphone', peer), 'granted')
  assert.equal(await get('camera'), 'ask')
  await control('notifications', 'allow')
  assert.equal(await get('notifications'), 'allow')
  session.isPersistent = () => false
  assert.equal(state('notifications'), 'denied')
  assert.deepEqual(start('notifications'), [false])
  assert.equal(shown, undefined)
  session.isPersistent = () => true
  assert(cameraAllowed())
  await control('camera')
  assert.equal(state('camera'), 'denied')
  assert(!cameraAllowed())
  blocked.clear()
  const checkRevocation = () => {
    const change = notificationChanges.pop()
    assert.equal(change.target, session)
    assert.deepEqual(change.change, [origin])
  }
  storageRefreshes.length = 0
  api.resetSitePermissions(origin, session)
  assert.deepEqual(storageRefreshes, ['/one', '/two'].map(path => [childOrigin + path, 'embedded-storage-refresh', childOrigin]))
  checkRevocation()
  set('notifications', 'allow')
  assert.equal(notificationChanges.pop().change, 'grant')
  set('notifications', 'block')
  checkRevocation()
  set('notifications', 'ask')
  checkRevocation()
  api.resetSitePermissions(undefined, session)
  assert.equal(notificationChanges.pop().change, 'all')
  noListeners()
  for (const [key, name] of [['location', 'geolocation'], ['clipboard', 'clipboard-read'], ['notifications', 'notifications']]) {
    set(name, 'allow')
    await control(key, 'ask')
    await respond(start(name), false, false, false)
    assert.equal(state(name), 'prompt')
    await respond(start(name), false, true, false)
    assert.equal(state(name), 'denied')
    assert.equal(state(name, peer), 'prompt')
    assert.equal(saved()[name], 'allow')
    assert.deepEqual(start(name), [false])
    assert.equal(shown, undefined)
    await control(key)
    assert.equal(state(name), 'granted')
    set(name, 'block')
    await control(key, 'ask')
    await respond(start(name), true, true, true)
    assert.equal(state(name), 'granted')
    assert.equal(saved()[name], 'block')
    assert(session.check(wc, name, origin, {}))
    assert(!session.check(null, name, origin, {}))
    if (name === 'notifications') {
      assert(api.canDeliverNotifications(wc, origin))
      assert(!api.canDeliverNotifications(peer, origin))
      download()
      assert.equal(state(name), 'granted')
      assert(api.canDeliverNotifications(wc, origin))
    }
    wc.emit('did-navigate', {}, childOrigin)
    assert.equal(state(name), 'prompt')
    await control(key)
    assert.equal(state(name), 'denied')
    set(name, 'ask')
    noListeners()
  }

  const stale = both()
  const staleId = shown.requestId
  await control('camera', 'ask')
  assert(dismissed.has(staleId))
  stale(true, true, false)
  assert.deepEqual(saved(), {})
  const queued = both()
  await control('camera')
  queued(true, true, false)
  assert.deepEqual(saved(), {})
  await control('camera', 'ask')
  await respond(start('media', ['video']), true, true, true)
  enabled = false
  session.extensions.emit('extension-unloaded', {}, extension)
  enabled = true
  session.extensions.emit('extension-loaded', {}, extension)
  assert.equal(state('camera'), 'prompt')
  noListeners()
  await control('camera')
  await control('notifications', 'ask')
  system.systemPermissionState = () => 'denied'
  system.checkSystemAccess = async () => ({ target: 'notifications', status: 'denied' })
  const recovery = start('notifications')
  api.respondToPermission(shown.requestId, true, true)
  await new Promise(setImmediate)
  assert.equal(shown.system.target, 'notifications')
  const retryId = shown.requestId
  assert.deepEqual(recovery, [])
  assert.equal(state('notifications'), 'denied')
  assert.equal(api.permissionStates(origin, wc, true).notifications, 'granted')
  await control('notifications')
  assert(dismissed.has(retryId))
  api.respondToPermission(retryId, true, false)
  assert.deepEqual(recovery, [false])
  assert.deepEqual(saved(), {})
  noListeners()
  let finish
  system.systemPermissionState = () => 'prompt'
  system.checkSystemAccess = () => new Promise(resolve => { finish = resolve })
  for (const change of [() => control('camera', 'ask'), () => control('camera', 'block'), () => control('camera')]) {
    await control('camera', 'ask')
    const waiting = start('media', ['video'])
    api.respondToPermission(shown.requestId, true, true)
    assert.deepEqual(waiting, [])
    assert.equal(api.permissionStates(origin, wc, true).camera, 'granted')
    await change()
    assert.deepEqual(waiting, [false])
    finish()
    await new Promise(setImmediate)
    assert.deepEqual(waiting, [false])
    assert.deepEqual(saved(), {})
    noListeners()
  }

  // Reload the same id with a new manifest, then grant and revoke optional controls without unloading.
  system.systemPermissionState = () => 'granted'
  await control('camera', 'allow', origin + '/*')
  await control('javascript', 'block')
  await control('cookies', 'block')
  assert(cameraAllowed())
  assert.equal(rules.javascript, true)
  assert.equal(session.cookies.listenerCount('changed'), 1)
  assert.deepEqual(overrides.proxy, { mode: 'direct' })
  assert.equal(overrides.fontSize, 24)
  assert.equal(overrides.searchSuggestions, false)
  assert.equal(animation, 'noAnimation')
  hints.emit('preconnect', {}, origin)
  assert.deepEqual(preconnected, [])
  // Electron can still resolve the old extension ID inside its unload callback.
  session.extensions.emit('extension-unloaded', {}, extension)
  assert(!cameraAllowed())
  assert.equal(session.cookies.listenerCount('changed'), 0)
  enabled = false
  current = { id: extension.id, permissions: new Set(['accessibilityFeatures.read']) }
  enabled = true
  session.extensions.emit('extension-loaded', {}, current)
  await new Promise(setImmediate)
  assert(!cameraAllowed())
  assert.equal(rules.javascript, false)
  assert.equal(rules.setting('javascript', origin), undefined)
  assert.equal(session.cookies.listenerCount('changed'), 0)
  assert.deepEqual(overrides.proxy, { mode: 'auto_detect' })
  assert.equal(overrides.fontSize, undefined)
  assert.equal(overrides.searchSuggestions, undefined)
  assert.equal(animation, 'animate')
  hints.emit('preconnect', {}, origin)
  assert.deepEqual(preconnected, [origin])
  await assert.rejects(control('javascript', 'allow'), /contentSettings permission/)
  await assert.rejects(proxy({ extension }, 'set', { value: { mode: 'system' } }), /proxy permission/)
  other.permissions.clear()
  accessChanged(other.id)
  await new Promise(setImmediate)
  assert.equal(overrides.proxy, undefined)
  current.permissions = new Set(['proxy', 'contentSettings'])
  accessChanged(current.id)
  await new Promise(setImmediate)
  assert.deepEqual(overrides.proxy, { mode: 'direct' })
  assert.equal(rules.javascript, true)
  assert.equal(session.cookies.listenerCount('changed'), 1)
  assert(cameraAllowed())
  current.permissions.clear()
  accessChanged(current.id)
  assert(!cameraAllowed())
  assert.equal(session.cookies.listenerCount('changed'), 0)
  assert.equal(rules.javascript, false)
  await new Promise(setImmediate)
  assert.equal(overrides.proxy, undefined)
  const displays = (...profiles) => {
    const screen = fixtures.electron.screen
    for (const event of ['display-added', 'display-removed', 'display-metrics-changed']) {
      screen.emit(event)
      assert.deepEqual(displayChanges.splice(0), profiles, event)
      assert.equal(screen.listenerCount(event), profiles.length ? 1 : 0, event)
    }
  }
  const sibling = []
  setup('second', sibling)
  displays('first', 'second')
  for (const dispose of cleanup) dispose()
  assert.equal(hints.listenerCount('preconnect'), 0)
  displays('second')
  for (const dispose of sibling) dispose()
  displays()
  const restart = []
  setup('restart', restart)
  displays('restart')
  for (const dispose of restart) dispose()
  displays()
}

async function unavailablePrompts() {
  const open = win.openOverlay
  const save = mocks['node:fs'].writeFileSync
  const requestNetwork = () => networkCheck({ resourceType: 'xhr', initiatorOrigin: origin, frame: wc.mainFrame, webContents: wc, url: 'https://local.example.test/' })
  const requestExternal = () => {
    api.permitExternalLaunch(wc)
    const replies = []
    session.request(wc, 'openExternal', value => replies.push(value), { ...mail, requestingUrl: origin, isMainFrame: true })
    return replies
  }
  const empty = () => {
    assert.equal(api.pendingPermissions.size, 0)
    noListeners()
  }
  let restricted
  win.focusedTabId = () => 'tab'
  session.on = (name, handler) => {
    assert.equal(name, 'file-system-access-restricted')
    restricted = handler
  }
  api.setupRestrictedFiles(session)
  set('openExternal:mailto', 'ask')
  win.openOverlay = state => {
    open(state)
    throw Error('Permission window closed')
  }
  const replies = []
  restricted(null, { webContents: wc, frame: wc.mainFrame, origin, isDirectory: true }, value => replies.push(value))
  assert.deepEqual(replies, ['deny'])
  assert.equal(shown.file.restricted, true)
  assert(dismissed.has(shown.requestId))
  empty()
  assert.deepEqual(await requestNetwork(), { cancel: true })
  assert.equal(shown.permission, 'local-network')
  empty()
  assert.deepEqual(requestExternal(), [false])
  assert.equal(shown.permission, 'openExternal:mailto')
  empty()

  win.openOverlay = open
  mocks['node:fs'].writeFileSync = () => { throw Error('Storage unavailable') }
  const network = requestNetwork()
  assert.equal(requestNetwork(), network)
  api.respondToPermission(shown.requestId, true, true)
  assert.deepEqual(await network, { cancel: true })
  assert.equal(saved()['local-network'], undefined)
  empty()
  const external = requestExternal()
  api.respondToPermission(shown.requestId, true, true)
  assert.deepEqual(external, [false])
  assert.equal(saved()['openExternal:mailto'], undefined)
  empty()
  mocks['node:fs'].writeFileSync = save
  delete session.on
  delete win.focusedTabId
}

async function mediaReplies() {
  const system = mocks['./systemAccess']
  system.systemTarget = key => ['camera', 'microphone'].includes(key) ? key : undefined
  system.systemPermissionState = () => 'granted'
  system.checkSystemAccess = async () => undefined
  const answers = []
  const start = (reply = value => answers.push(value)) => {
    shown = undefined
    session.request(wc, 'media', reply, { requestingUrl: origin, isMainFrame: true, mediaTypes: ['video', 'audio'] })
  }
  const check = async expected => {
    await new Promise(setImmediate)
    assert.deepEqual(answers.splice(0), [expected])
    assert.equal(api.pendingPermissions.size, 0)
    noListeners()
  }
  const send = wc.send
  const open = win.openOverlay
  const dismiss = win.dismissRequest
  const failedDismissal = id => {
    dismiss(id)
    throw Error('Permission window closed')
  }
  const failedPrompt = async () => {
    win.openOverlay = state => {
      open(state)
      throw Error('Could not show permission prompt')
    }
    win.dismissRequest = failedDismissal
    start()
    await check(false)
    assert(dismissed.has(shown.requestId))
    api.respondToPermission(shown.requestId, true, false)
    assert.deepEqual(answers, [])
    win.openOverlay = open
    win.dismissRequest = dismiss
  }
  await failedPrompt()
  assert.deepEqual(saved(), {})
  start()
  const firstId = shown.requestId
  const queued = camera()
  win.dismissRequest = failedDismissal
  navigate(wc.mainFrame)
  await check(false)
  assert(dismissed.has(firstId) && dismissed.has(shown.requestId))
  queued(true, true, false)
  win.dismissRequest = dismiss

  const save = mocks['node:fs'].writeFileSync
  start()
  mocks['node:fs'].writeFileSync = () => { throw Error('Could not save site permissions') }
  api.respondToPermission(shown.requestId, true, true)
  mocks['node:fs'].writeFileSync = save
  await check(false)
  assert(dismissed.has(shown.requestId))
  api.respondToPermission(shown.requestId, true, true)
  assert.deepEqual(answers, [])
  assert.deepEqual(saved(), {}, 'A failed combined decision must not leave a camera grant in memory')

  const fs = mocks['node:fs']
  const { renameSync, rmSync } = fs
  const writes = []
  const removed = []
  fs.writeFileSync = (path, data, options) => writes.push({ path, entry: JSON.parse(data)[origin], options })
  fs.renameSync = () => { throw Error('Could not replace site permissions') }
  fs.rmSync = path => removed.push(path)
  start()
  api.respondToPermission(shown.requestId, true, true)
  await check(false)
  assert.deepEqual(saved(), {})
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].entry, { camera: 'allow', microphone: 'allow' })
  assert.deepEqual(writes[0].options, { mode: 0o600, flag: 'wx' })
  assert.deepEqual(removed, [writes[0].path])
  Object.assign(fs, { writeFileSync: save, renameSync, rmSync })
  set('camera', 'allow')
  start()
  assert.equal(shown.permission, 'microphone')
  api.respondToPermission(shown.requestId, true, true)
  assert.deepEqual(saved(), { camera: 'allow', microphone: 'allow' })
  // A frame can disappear after the grants are saved but before the final permission update.
  wc.send = () => { throw Error('Frame closed after consent') }
  await check(false)
  wc.send = send

  start(value => {
    answers.push(value)
    throw Error('Native callback already consumed')
  })
  await check(true)

  const denied = { target: 'microphone', status: 'denied' }
  system.checkSystemAccess = async () => denied
  await failedPrompt()

  for (const success of [false, true]) {
    system.checkSystemAccess = async () => denied
    start()
    await new Promise(setImmediate)
    assert.deepEqual(answers, [])
    assert.equal(shown.system, denied)
    const retry = shown.requestId
    system.checkSystemAccess = async () => {
      if (!success) throw Error('Retry failed')
    }
    api.respondToPermission(retry, true, false)
    api.respondToPermission(retry, false, false)
    await check(success)
  }

  const pending = Promise.withResolvers()
  system.checkSystemAccess = () => pending.promise
  start()
  navigate(wc.mainFrame)
  pending.reject(Error('Late authorization failure'))
  await check(false)
  set('camera', 'ask')
  set('microphone', 'ask')
}

async function nativeConsent() {
  const system = mocks['./systemAccess']
  system.systemTarget = key => key === 'camera' ? key : undefined
  system.systemPermissionState = () => 'prompt'
  let finish
  system.checkSystemAccess = async () => new Promise(resolve => { finish = resolve })
  api.setSitePermission(childOrigin, 'camera', 'allow', session)
  for (const cancel of [() => navigate(child), () => wc.emit('render-process-gone')]) {
    const answers = []
    shown = undefined
    session.request(wc, 'media', value => answers.push(value), media)
    assert.equal(typeof finish, 'function')
    cancel()
    assert.deepEqual(answers, [false])
    finish({ target: 'camera', status: 'denied' })
    await new Promise(setImmediate)
    assert.deepEqual(answers, [false])
    assert.equal(shown, undefined)
    noListeners()
  }
  const answers = []
  session.request(wc, 'media', value => answers.push(value), media)
  finish({ target: 'camera', status: 'denied' })
  await new Promise(setImmediate)
  assert.equal(shown.system.target, 'camera')
  navigate(child)
  api.respondToPermission(shown.requestId, true, true)
  assert.deepEqual(answers, [false])
  noListeners()

  const deliveries = []
  child.send = (...args) => deliveries.push(args)
  sibling.send = () => assert.fail('unrelated sibling received media permissions')
  system.systemPermissionState = () => 'granted'
  session.request(wc, 'media', value => answers.push(value), media)
  finish()
  await new Promise(setImmediate)
  assert.deepEqual(answers, [false, true])
  assert.deepEqual(deliveries.pop(), ['openarc-frame-media', childOrigin, { camera: 'granted', microphone: 'prompt' }])
  deliveries.length = 0
  api.setSitePermission('https://unrelated.invalid', 'camera', 'block', session)
  assert.equal(deliveries.length, 0)
  api.setSitePermission(childOrigin, 'camera', 'block', session)
  assert.deepEqual(deliveries.pop(), ['openarc-frame-media', childOrigin, { camera: 'denied', microphone: 'prompt' }])
  child.detached = true
  api.broadcastPermissionStates(session)
  child.detached = false
  child.origin = origin
  api.broadcastPermissionStates(session)
  child.origin = childOrigin
  assert.equal(deliveries.length, 0)
  noListeners()
}

async function captureLifecycle() {
  const timers = new Set()
  const schedule = check => {
    const timer = { check, unref() { return this } }
    timers.add(timer)
    return timer
  }
  const clear = timer => timers.delete(timer)
  class Track extends EventTarget {
    constructor(type) {
      super()
      this.type = type
    }
    get readyState() { return this.done ? 'ended' : 'live' }
    get kind() { return this.type }
    getSettings() { return { displaySurface: this.surface } }
    stop() { this.done = true }
    clone() { return new Track(this.type) }
    end() {
      this.done = true
      this.dispatchEvent(new Event('ended'))
    }
  }
  class Stream {
    constructor(tracks) { this.tracks = tracks }
    getTracks() { return this.tracks }
    removeTrack(track) { this.tracks = this.tracks.filter(t => t !== track) }
    clone() { return new Stream(this.tracks.map(t => new Track(t.kind))) }
  }
  class Devices {
    async getUserMedia(...kinds) { return new Stream(kinds.map(kind => new Track(kind))) }
    async getDisplayMedia(error) {
      if (error instanceof Stream) return error
      if (error) throw error
      return new Stream([new Track('video')])
    }
  }
  class Peer extends EventTarget {
    connectionState = 'new'
    receivers = []
    getReceivers() { return this.receivers }
    setRemoteDescription(description, ...callbacks) {
      this.args = [description, ...callbacks]
      return this.pending = Promise.resolve()
    }
    connect(state = 'connected') {
      this.connectionState = state
      this.dispatchEvent(new Event('connectionstatechange'))
    }
    receive(track) {
      this.receivers.push({ track })
      this.dispatchEvent(Object.assign(new Event('track'), { track }))
    }
    close() { this.connectionState = 'closed' }
  }
  const page = { MediaStream: Stream, MediaStreamTrack: Track, MediaDevices: Devices, RTCPeerConnection: Peer }
  const install = Function('require', 'exports', 'window', 'MediaStream', 'MediaStreamTrack', 'setInterval', 'clearInterval',
    compile('src/preload/liveState.ts') + '\nreturn installPageHooks')(() => ({}), {}, page, Stream, Track, schedule, clear)
  const core = {}
  const activity = {
    electron: { app: new EventEmitter() },
    './pip': { pip: { isActive: () => false } },
    './profiles': { hasActiveDownload: () => false }
  }
  Function('exports', 'require', 'setInterval', 'clearInterval', compile('src/main/tabs.ts'))(core,
    name => activity[name] ?? {}, schedule, clear)
  const tabs = core.tabs
  const tab = { recording: null }
  tabs.patch = (_id, patch) => Object.assign(tab, patch)
  tabs.get = () => tab
  const main = { origin, processId: 1, routingId: 1, isDestroyed: () => false }
  main.top = main
  const sub = { ...child, top: main, parent: main, processId: 2, routingId: 1 }
  const other = { ...sub, routingId: 2 }
  tabs.views.set('a', { webContents: { mainFrame: main, isDestroyed: () => false, isBeingCaptured: () => false, isLoadingMainFrame: () => false } })
  const report = frame => (camera, microphone, sharing, device, rtcMedia) => tabs.setLiveState('a', frame, { camera, microphone, sharing, device, rtcMedia })
  const starts = []
  // A site-supplied document PiP can start its own share. Only wrap that realm's display API.
  const pipUserMedia = Devices.prototype.getUserMedia
  const pipDisplayMedia = Devices.prototype.getDisplayMedia
  const pipStop = Track.prototype.stop
  const describe = Peer.prototype.setRemoteDescription
  install(null, false, result => starts.push(result))
  assert.equal(Devices.prototype.getUserMedia, pipUserMedia)
  assert.equal(Track.prototype.stop, pipStop)
  assert.equal(Peer.prototype.setRemoteDescription, describe)
  const doc = new Devices()
  await assert.rejects(doc.getDisplayMedia(new DOMException('Invalid capture constraints', 'AbortError')), { name: 'NotAllowedError' })
  assert.deepEqual(starts, [])
  const pipVideo = Object.assign(new Track('video'), { surface: 'monitor' })
  const pipAudio = new Track('audio')
  pipAudio.stop()
  const pipStream = await doc.getDisplayMedia(new Stream([pipVideo, pipAudio]))
  assert.deepEqual(pipStream.getTracks(), [pipVideo])
  assert.deepEqual(starts.splice(0), ['audio-unavailable'])
  assert.equal(timers.size, 0)
  pipVideo.stop()
  Devices.prototype.getDisplayMedia = pipDisplayMedia
  const revoke = install(report(main), false, result => starts.push(result))
  const peer = new Peer()
  assert.equal(peer.setRemoteDescription.length, describe.length)
  assert.equal(peer.setRemoteDescription.name, describe.name)
  const args = [{ type: 'offer' }, () => {}, () => {}]
  assert.equal(peer.setRemoteDescription(...args), peer.pending)
  assert.deepEqual(peer.args, args)
  peer.connect()
  assert.equal(tabs.activityBlocker('a'), null, 'a data channel alone is not remote media')
  const incoming = Object.assign(new Track('video'), { muted: true })
  peer.receive(incoming)
  assert.equal(timers.size, 0)
  incoming.muted = false
  incoming.dispatchEvent(new Event('unmute'))
  assert.equal(tab.recording, null)
  assert.equal(tabs.liveState('a').capturing, false)
  assert.equal(tabs.activityBlocker('a'), 'WebRTC media')
  peer.connect('disconnected')
  assert.equal(tabs.activityBlocker('a'), null)
  peer.connect()
  const second = new Peer()
  await second.setRemoteDescription({ type: 'answer' })
  const remoteAudio = new Track('audio')
  second.receive(remoteAudio)
  second.connect()
  incoming.stop()
  assert.equal(tabs.activityBlocker('a'), 'WebRTC media')
  remoteAudio.muted = true
  remoteAudio.dispatchEvent(new Event('mute'))
  assert.equal(tabs.activityBlocker('a'), null)
  remoteAudio.muted = false
  remoteAudio.dispatchEvent(new Event('unmute'))
  second.close()
  assert.equal(timers.size, 1)
  for (const timer of timers) timer.check()
  assert.equal(timers.size, 0)
  assert.equal(tabs.activityBlocker('a'), null)
  report(sub)(false, false, false, false, true)
  assert.equal(tabs.activityBlocker('a'), 'WebRTC media')
  tabs.pruneCaptures('a', 2, 1)
  assert.equal(tabs.activityBlocker('a'), null)
  assert.equal(timers.size, 0)
  const devices = new Devices()
  const both = await devices.getUserMedia('video', 'audio')
  const [video, audio] = both.getTracks()
  const copy = video.clone()
  let ended = 0
  video.addEventListener('ended', () => ended++)
  assert.equal(tab.recording, 'camera')
  audio.stop()
  video.stop()
  assert.equal(ended, 0)
  assert.equal(tab.recording, 'camera')
  copy.stop()
  const [camera] = (await devices.getUserMedia('video')).getTracks()
  assert.equal(tab.recording, null, 'a quick camera-only reacquisition must not inherit the recording dot')
  assert.equal(tabs.activityBlocker('a'), 'camera or microphone')
  camera.end()
  assert.equal(timers.size, 0)
  await assert.rejects(devices.getDisplayMedia(new DOMException('Invalid capture constraints', 'AbortError')), { name: 'NotAllowedError' })
  for (const error of [
    new DOMException('Capture stopped', 'AbortError'),
    new DOMException('Permission denied by user', 'NotAllowedError'),
    new TypeError('Invalid capture constraints')
  ]) await assert.rejects(devices.getDisplayMedia(error), failure => failure === error)
  assert.deepEqual(starts, [], 'no recovery on cancellation or invalid input')
  for (const error of [
    new DOMException('Could not start video source', 'NotReadableError'),
    new DOMException('Could not start audio source', 'NotReadableError'),
    new DOMException('Permission denied by system', 'NotAllowedError'),
    new DOMException('Timeout starting video source', 'AbortError')
  ]) {
    await assert.rejects(devices.getDisplayMedia(error), failure => failure === error)
    assert.deepEqual(starts.splice(0), ['failed'], error.message)
  }
  const display = await devices.getDisplayMedia()
  const [displayCopy] = display.clone().getTracks()
  display.getTracks()[0].stop()
  assert.equal(tab.recording, null)
  assert.equal(tabs.activityBlocker('a'), 'screen sharing')
  displayCopy.end()
  assert.equal(tabs.liveState('a').sharing, false)
  assert.equal(timers.size, 0)
  for (const [surface, audioState, expected] of [
    ['browser', 'ended', []], ['window', 'ended', ['started']], ['monitor', 'absent', ['audio-unavailable']],
    ['monitor', 'live', ['started']], ['monitor', 'ended', ['audio-unavailable']]
  ]) {
    const video = Object.assign(new Track('video'), { surface })
    const audio = new Track('audio')
    if (audioState === 'ended') audio.end()
    const stream = new Stream(audioState === 'absent' ? [video] : [video, audio])
    assert.equal(await devices.getDisplayMedia(stream), stream)
    assert.equal(video.readyState, 'live')
    assert.equal(tabs.activityBlocker('a'), 'screen sharing')
    if (audioState === 'live') audio.end()
    const omitted = audioState === 'absent' || (surface === 'monitor' && audioState === 'ended')
    assert.deepEqual(stream.getTracks(), omitted ? [video] : [video, audio], surface + ' ' + audioState)
    assert.deepEqual(starts.splice(0), expected, surface + ' ' + audioState)
    video.stop()
    assert.equal(timers.size, 0)
  }
  const [mic] = (await devices.getUserMedia('audio')).getTracks()
  const micCopy = mic.clone()
  let stateAtEnd
  mic.addEventListener('ended', () => { stateAtEnd = micCopy.readyState })
  report(sub)(true, false, false)
  report(other)(false, false, true)
  tabs.setLiveState('a', sub, 'frame-draft')
  revoke('granted', 'denied')
  assert.equal(stateAtEnd, 'ended')
  assert.equal(tab.recording, 'camera')
  assert.equal(timers.size, 1)
  tabs.pruneCaptures('a', 2, 1)
  assert.equal(tab.recording, null)
  assert.equal(tabs.activityBlocker('a'), 'screen sharing')
  other.detached = true
  for (const timer of timers) timer.check()
  assert.equal(tabs.activityBlocker('a'), 'unsaved form')
  assert.equal(timers.size, 0)
  report(sub)(true, true, false)
  tabs.clearLiveState('a')
  assert.equal(timers.size, 0)
  assert.equal(tabs.liveState('a'), undefined)
}

async function screenShare() {
  const capture = {}
  const windows = mocks['./windows'].windows
  const tabs = mocks['./tabs'].tabs
  const row = { id: 'tab', profileId: 'main', live: true, windowScope: null }
  const rows = { tab: row }
  win.kind = 'main'
  win.state = {}
  win.pageId = id => id
  mocks.electron.webContents.fromFrame = () => wc
  tabs.get = id => rows[id]
  windows.forContents = () => win
  mocks['./store'].store = { state: { tabs: rows } }
  Function('exports', 'require', 'process', compile('src/main/displayCapture.ts'))(capture, name => mocks[name], { platform: 'darwin', getSystemVersion: () => '15' })
  const rejectOrigin = async (frame, securityOrigin) => {
    shown = undefined
    const result = capture.chooseDisplay({ frame, securityOrigin, videoRequested: true })
    assert.equal(shown, undefined)
    assert.equal(await result, null)
    noListeners()
  }
  await rejectOrigin(wc.mainFrame, childOrigin)
  await rejectOrigin(child, origin)
  await rejectOrigin(child, childOrigin + '.other/')
  await rejectOrigin(child, '')
  await rejectOrigin({ ...child, origin: 'null' }, 'null')
  await rejectOrigin({ ...child, detached: true }, childOrigin)
  assert.equal(await capture.chooseDisplay({ frame: child, securityOrigin: childOrigin, videoRequested: false, audioRequested: true }), null)
  assert.equal(shown, undefined, 'no audio-only display picker')
  const topLevel = capture.chooseDisplay({ frame: wc.mainFrame, securityOrigin: origin + '/', videoRequested: true })
  assert.equal(shown.origin, origin)
  capture.respondToScreenShare(shown.requestId, null)
  assert.equal(await topLevel, null)
  noListeners()
  const pick = () => capture.chooseDisplay({ frame: child, securityOrigin: childOrigin, videoRequested: true })
  const picks = Array.from({ length: 24 }, pick)
  assert.equal(shown.permission, 'display-capture')
  assert.equal(wc.listenerCount('render-process-gone'), 1)
  wc.emit('render-process-gone')
  assert.deepEqual(await Promise.all(picks), picks.map(() => null))
  assert(dismissed.has(shown.requestId))
  noListeners()
  const waiting = pick()
  navigate(child)
  assert.equal(await waiting, null)
  noListeners()
  const target = { origin: 'https://share.invalid', isDestroyed: () => false }
  const targetPage = { mainFrame: target, session, isCrashed: () => false, isDestroyed: () => false, getURL: () => target.origin, getTitle: () => 'Example' }
  rows.destination = { ...row, id: 'destination' }
  tabs.view = () => ({ webContents: targetPage })
  let picker
  const previous = win.openOverlay
  mocks['./pip'].pip.documentOpenerId = () => 'tab'
  await rejectOrigin(wc.mainFrame, childOrigin)
  win.openOverlay = overlay => { picker = overlay }
  const docPip = capture.chooseDisplay({ frame: wc.mainFrame, securityOrigin: origin + '/', videoRequested: true })
  assert.equal(picker.permission.origin, origin)
  assert.equal(picker.permission.fromDocumentPip, true)
  capture.respondToScreenShare(picker.permission.requestId, picker.screenSources[0].id)
  assert.deepEqual(await docPip, { video: target })
  noListeners()
  mocks['./pip'].pip.documentOpenerId = () => undefined
  const raced = pick()
  capture.respondToScreenShare(picker.permission.requestId, picker.screenSources[0].id)
  wc.emit('render-process-gone')
  assert.equal(await raced, null)
  noListeners()
  let access = 'granted'
  let enumerations = 0
  mocks.electron.systemPreferences = { getMediaAccessStatus: () => {
    if (access === 'error') throw Error('Synthetic screen access check failed')
    return access
  } }
  mocks.electron.desktopCapturer = { getSources: async ({ types }) => {
    enumerations++
    return [{ id: types[0] + ':101:0', name: 'Screen', thumbnail: { toDataURL: () => '' } }]
  } }
  const desktop = pick()
  let requestId = picker.permission.requestId
  win.showingRequest = (kind, id, sender) => kind === 'screenShare' && id === requestId && sender === wc
  const enumerate = async (type = 'screen') => (await capture.screenSources({ requestId, type }, wc)).sources[0].id
  for (const failure of ['unknown', 'error']) {
    access = failure
    assert.deepEqual(await capture.screenSources({ requestId, type: 'screen', request: true }, wc), { status: 'unknown', sources: [] })
    assert.equal(enumerations, 0)
  }
  access = 'granted'
  const hidden = await enumerate()
  capture.clearDesktopSources(requestId, wc)
  assert.equal(capture.respondToScreenShare(requestId, hidden), 'unavailable')
  const loading = capture.screenSources({ requestId, type: 'screen' }, wc)
  capture.clearDesktopSources(requestId, wc)
  assert.deepEqual(await loading, { status: 'cancelled', sources: [] })
  const oldList = await enumerate()
  const stale = await enumerate()
  assert.equal(capture.respondToScreenShare(requestId, oldList), 'unavailable')
  access = 'error'
  assert.equal(capture.respondToScreenShare(requestId, stale), 'unknown')
  access = 'granted'
  assert.equal(capture.respondToScreenShare(requestId, stale), 'unknown')
  const before = await enumerate()
  assert.notEqual(before, stale)
  access = 'denied'
  assert.equal(capture.respondToScreenShare(requestId, before), 'denied')
  assert.equal(capture.respondToScreenShare(requestId, before), 'denied')
  access = 'granted'
  const after = await enumerate()
  assert.notEqual(before, after)
  assert.equal(capture.respondToScreenShare(requestId, before), 'denied')
  capture.respondToScreenShare(requestId, after)
  assert.deepEqual(await desktop, { video: { id: 'screen:101:0', name: 'Screen' } })
  const notices = []
  win.toast = (message, _url, options) => notices.push([message, options])
  const started = (result, frame = child) => capture.screenCaptureStarted(wc, frame, result)
  // A borrowed call panel reuses the original page. A Document PiP child has a separate opener.
  const { forTab, forContents, pageOwner } = windows
  windows.pageOwner = id => id === 'tab' ? win : null
  windows.forTab = windows.forContents = () => ({ ...win, id: 2, openOverlay: () => {} })
  for (const borrowed of [false, true]) {
    mocks['./pip'].pip.documentOpenerId = () => borrowed ? undefined : 'tab'
    picker = undefined
    const presentation = capture.chooseDisplay({ frame: wc.mainFrame, securityOrigin: origin, videoRequested: true })
    assert.ok(picker, (borrowed ? 'Borrowed call' : 'Document PiP') + ' should show the picker in its original window')
    assert.equal(picker.permission.fromDocumentPip, !borrowed)
    requestId = picker.permission.requestId
    capture.respondToScreenShare(requestId, await enumerate())
    assert.equal((await presentation).video.id, 'screen:101:0')
    started('failed', wc.mainFrame)
    assert.equal(notices.splice(0)[0]?.[0], 'Screen sharing couldn’t start')
    noListeners()
  }
  Object.assign(windows, { forTab, forContents, pageOwner })
  started('audio-unavailable')
  assert.equal(notices.length, 0, 'no audio warning without consent')
  const share = () => capture.chooseDisplay({ frame: child, securityOrigin: childOrigin, videoRequested: true, audioRequested: true })
  const grant = async (type, audio) => {
    const result = share()
    requestId = picker.permission.requestId
    const id = type === 'tab' ? picker.screenSources[0].id : await enumerate(type)
    capture.respondToScreenShare(requestId, id, audio)
    const streams = await result
    assert.equal(streams.audio, !audio || type === 'window' ? undefined : type === 'screen' ? 'loopback' : target)
  }
  for (const [type, audio, status, message] of [
    ['screen', false, 'audio-unavailable'], ['tab', true, 'audio-unavailable'], ['tab', true, 'failed'], ['screen', true, 'started'],
    ['screen', true, 'audio-unavailable', 'Sharing without system audio'], ['screen', false, 'failed', 'Screen sharing couldn’t start'],
    ['screen', true, 'failed', 'Screen sharing couldn’t start'], ['window', true, 'failed', 'Screen sharing couldn’t start'],
    ['window', true, 'audio-unavailable']
  ]) {
    await grant(type, audio)
    started('failed', wc.mainFrame)
    assert.equal(notices.length, 0, 'wrong frame')
    started(status)
    started('failed')
    assert.deepEqual(notices.splice(0), message ? [[message, { screenSettings: true }]] : [])
  }
  await grant('screen', true)
  const cancelled = share()
  capture.respondToScreenShare(picker.permission.requestId, null)
  assert.equal(await cancelled, null)
  started('failed')
  assert.equal(notices.length, 0, 'a cancelled picker retires an earlier desktop choice')
  await grant('screen', true)
  win.id = 100
  started('failed')
  win.id = 1
  assert.equal(notices.length, 0, 'request moved to another window')
  await grant('screen', true)
  child.origin = origin
  started('audio-unavailable')
  child.origin = childOrigin
  started('failed')
  assert.equal(notices.length, 0, 'a replaced document cannot reuse the choice')
  await grant('screen', true)
  const owner = mocks['./tabs'].tabs.tabForWebContents
  mocks['./tabs'].tabs.tabForWebContents = () => ({ id: 'other' })
  started('failed')
  mocks['./tabs'].tabs.tabForWebContents = owner
  assert.equal(notices.length, 0, 'request belongs to a different tab in the same window')
  await grant('screen', false)
  win.canPromptFor = () => false
  started('failed')
  win.canPromptFor = () => true
  assert.equal(notices.length, 0, 'hidden requesting tab')
  const moved = share()
  targetPage.getURL = () => target.origin + '/next'
  capture.respondToScreenShare(picker.permission.requestId, picker.screenSources[0].id, true)
  assert.equal(await moved, null)
  noListeners()

  // Both windows have the same Today rows but can be showing different pages.
  const privateSession = { isPersistent: () => false }
  const pages = {}
  const add = (id, fields = {}, partition = session) => {
    rows[id] = { ...row, id, ...fields }
    pages[id] = { ...targetPage, mainFrame: { ...target }, getTitle: () => id, session: partition }
  }
  add('tab')
  add('destination')
  add('single')
  add('callerCopy', { sharedTabId: 'tab', windowScope: 2 })
  add('localCopy', { sharedTabId: 'destination', windowScope: 2 })
  add('otherCopy', { sharedTabId: 'destination', windowScope: 3 })
  add('otherProfile', { profileId: 'other' })
  add('otherSession', {}, privateSession)
  add('little', { windowScope: 4 })
  add('private', { windowScope: 5 }, privateSession)
  add('privateSibling', { windowScope: 5 }, privateSession)
  add('otherPrivateWindow', { windowScope: 6 }, privateSession)
  tabs.view = id => ({ webContents: pages[id] })
  const second = { ...win, id: 2, state: {}, pageId: id => ({ tab: 'callerCopy', destination: 'localCopy' })[id] ?? id }
  const checkSources = async (window, requester, expected) => {
    windows.forTab = windows.forContents = () => window
    tabs.tabForWebContents = () => rows[requester]
    const pending = pick()
    assert.deepEqual(picker.screenSources.map(s => s.name).sort(), expected, 'window ' + window.id + ', requester ' + requester)
    const choice = picker.screenSources.find(s => s.name === expected[0])
    capture.respondToScreenShare(picker.permission.requestId, choice.id)
    assert.equal((await pending).video, pages[expected[0]].mainFrame)
    noListeners()
  }
  await checkSources(win, 'tab', ['destination', 'single'])
  await checkSources(second, 'callerCopy', ['localCopy', 'single'])
  await checkSources(second, 'single', ['callerCopy', 'localCopy'])
  rows.destination.live = false
  add('peek', { windowScope: 2 })
  second.state.peekTabId = 'peek'
  await checkSources(second, 'peek', ['callerCopy', 'localCopy', 'single'])
  wc.session = privateSession
  await checkSources({ ...win, kind: 'incognito', id: 5 }, 'private', ['privateSibling'])
  wc.session = session
  tabs.tabForWebContents = owner
  Object.assign(windows, { forTab, forContents })
  win.openOverlay = previous
}

const timeout = setTimeout(() => assert.fail('A permission callback remained unresolved'), 5000)
extensionConsent().then(unavailablePrompts).then(mediaReplies).then(nativeConsent).then(captureLifecycle).then(screenShare).then(() => {
  const onClose = camera()
  wc.emit('destroyed')
  onClose(true, true, false)
  noListeners()
  console.log('All 46 session permissions, extension rules, file scope, external handoff, iframe ownership, capture lifecycle, native consent, screen picker and renderer loss passed')
}).catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => clearTimeout(timeout))
