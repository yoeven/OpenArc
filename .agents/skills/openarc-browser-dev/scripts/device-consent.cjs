// Synthetic Electron events only. Run with Node from the repository root.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const ts = require('typescript')
const sourceApi = {}
const watcher = require('node:fs').readFileSync('src/main/permissionSource.ts', 'utf8')
Function('exports', ts.transpileModule(watcher, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText)(sourceApi)
const source = require('node:fs').readFileSync('src/main/devices.ts', 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const ses = new EventEmitter()
ses.setDevicePermissionHandler = check => { ses.check = check }
const frame = { origin: 'https://fixture.example', isDestroyed: () => false }
const child = { ...frame, origin: 'https://child.example', top: frame }
const wc = Object.assign(new EventEmitter(), { mainFrame: frame, session: ses, isDestroyed: () => false, isCrashed: () => false })
const overlays = new Map()
let visible = true
let minimized = false
let failOverlay = false
let failWrite = false
let page = wc
let uid = 0
let opens = 0
const win = {
  win: { isDestroyed: () => false, isVisible: () => true, isMinimized: () => minimized },
  state: {},
  canPromptFor: () => visible,
  openOverlay({ chooser }) {
    opens++
    overlays.set(chooser.requestId, chooser)
    if (failOverlay) throw Error('test overlay failure')
  },
  dismissRequest: id => overlays.delete(id),
  showingRequest: (kind, id) => kind === 'deviceChooser' && overlays.keys().next().value === id
}
const permissions = {}
const blocked = new Set()
const watchers = new Set()
const mocks = {
  electron: { webContents: { fromFrame: () => wc } },
  './permissionSource': sourceApi,
  './browserSettings': { permissionBlockedByDefault: kind => blocked.has(kind) },
  './store': { uid: () => String(++uid) },
  './tabs': { tabs: { tabForWebContents: () => ({ id: 'owner' }), view: () => ({ webContents: page }) } },
  './windows': { windows: { forTab: () => win } },
  './profiles': {
    watchRules(session, check) {
      assert.equal(session, ses)
      watchers.add(check)
      return () => watchers.delete(check)
    },
    getSitePermissions: origin => permissions[origin] ?? {},
    setSitePermission(origin, key, value, session) {
      assert.equal(session, ses)
      if (failWrite) throw Error('test write failure')
      permissions[origin] ??= {}
      permissions[origin][key] = value
    }
  }
}
const api = {}
Function('exports', 'require', code)(api, name => mocks[name])
api.setupDeviceChoosers(ses)
api.setupBluetoothChooser(wc)
const event = { preventDefault() {} }
const device = { deviceId: 'test', portId: 'test', vendorId: 1, productId: 2, serialNumber: '001', name: 'Test', productName: 'Test', portName: 'port A', displayName: 'Test' }
const replies = []
const reply = id => replies.push(id)
function choose(id, selection = overlays.get(id)?.devices[0]?.id ?? 'missing') {
  api.respondToDeviceChooser(id, selection)
  overlays.delete(id)
}
function request(kind, target = frame, data = device) {
  if (kind === 'bluetooth') wc.emit('select-bluetooth-device', event, [data], reply)
  else if (kind === 'serial') ses.emit('select-serial-port', event, [data], wc, reply)
  else ses.emit('select-' + kind + '-device', event, { frame: target, deviceList: [data] }, reply)
  return [...overlays.keys()].at(-1)
}

for (const [kind, cancelled] of [['hid', null], ['usb', undefined], ['serial', ''], ['bluetooth', '']]) {
  const pending = request(kind)
  assert(overlays.has(pending))
  blocked.add(kind)
  choose(pending)
  request(kind)
  assert.equal(overlays.size, 0)
  assert.deepEqual(replies.splice(0), [cancelled, cancelled])
  blocked.delete(kind)
  const changing = request(kind)
  blocked.add('unrelated')
  watchers.forEach(check => check())
  assert(overlays.has(changing))
  blocked.add(kind)
  watchers.forEach(check => check())
  assert.equal(overlays.size, 0)
  assert.equal(watchers.size, 0)
  blocked.clear()
  choose(changing)
  assert.deepEqual(replies.splice(0), [cancelled])
  failOverlay = true
  request(kind)
  failOverlay = false
  assert.deepEqual(replies.splice(0), [cancelled])
  assert.equal(overlays.size, 0)
  assert.equal(watchers.size, 0)
  const swapped = request(kind)
  page = {}
  choose(swapped)
  page = wc
  assert.deepEqual(replies.splice(0), [cancelled])
  const hidden = request(kind)
  minimized = true
  choose(hidden)
  minimized = false
  assert.deepEqual(replies.splice(0), [cancelled])
}

for (const kind of ['hid', 'usb']) {
  request(kind, null)
  request(kind, { ...child, detached: true })
  assert.equal(overlays.size, 0)
  assert.deepEqual(replies.splice(0), kind === 'hid' ? [null, null] : [undefined, undefined])
}

for (const deviceType of ['usb', 'hid', 'serial']) {
  const check = { origin: frame.origin + '/', deviceType, device }
  assert(!ses.check(check))
  const denied = deviceType === 'hid' ? null : deviceType === 'serial' ? '' : undefined
  failWrite = true
  choose(request(deviceType, deviceType === 'serial' ? frame : child))
  failWrite = false
  assert.deepEqual(replies.splice(0), [denied])
  assert.equal(watchers.size, 0)
  assert.equal(wc.listenerCount('did-start-navigation'), 0)
  assert(!ses.check(check))
  assert(!ses.check({ ...check, origin: child.origin }))
  const requestId = request(deviceType)
  choose(requestId)
  choose(requestId)
  assert.deepEqual(replies.splice(0), ['test'])
  assert(ses.check(check))
  blocked.add(deviceType)
  assert(!ses.check(check))
  blocked.delete(deviceType)
  assert(ses.check(check))
  assert(!ses.check({ ...check, origin: child.origin }))
  assert(!ses.check({ ...check, device: { ...device, serialNumber: 'other' } }))
  ses.emit(deviceType === 'serial' ? 'serial-port-revoked' : deviceType + '-device-revoked', event, { origin: frame.origin, device, port: device })
  assert(!ses.check(check))
  for (const serialNumber of ['', '   ']) {
    choose(request(deviceType, frame, { ...device, serialNumber }))
    assert.deepEqual(replies.splice(0), ['test'])
    assert(!ses.check({ ...check, device: { ...device, serialNumber } }))
  }
  const update = (action, data) => {
    if (deviceType === 'hid') ses.emit('hid-device-' + action, event, { frame, device: data })
    else ses.emit((deviceType === 'usb' ? 'usb-device-' : 'serial-port-') + action, event, data, wc)
  }
  const hotplug = request(deviceType)
  const offered = () => overlays.get(hotplug).devices
  const old = offered()[0].id
  const other = { ...device, portId: 'other', deviceId: 'other', portName: 'port B', serialNumber: '002' }
  update('added', other)
  assert.equal(offered().length, 2)
  assert.notEqual(offered()[0].name, offered()[1].name)
  assert.equal(offered()[0].id, old)
  update('removed', device)
  update('added', { ...device, serialNumber: '003' })
  assert(!offered().some(d => d.id === old))
  choose(hotplug, old)
  assert.deepEqual(replies.splice(0), [denied])
  assert(!ses.check({ ...check, device: { ...device, serialNumber: '003' } }))
  const updated = request(deviceType)
  const original = overlays.get(updated).devices[0].id
  update('added', { ...device, serialNumber: '004' })
  assert.equal(overlays.get(updated).devices.length, 1)
  assert.notEqual(overlays.get(updated).devices[0].id, original)
  choose(updated, original)
  assert.deepEqual(replies.splice(0), [denied])
}

const owner = request('usb', child)
const waiting = request('usb')
ses.emit('usb-device-added', event, { ...device, deviceId: 'unattributed' }, wc)
assert.equal(overlays.get(owner).devices.length, 1)
assert.equal(overlays.get(waiting).devices.length, 1)
choose(waiting)
choose(owner)
assert.deepEqual(replies.splice(0), [undefined, 'test'])
assert(ses.check({ origin: child.origin, deviceType: 'usb', device }))
assert(!ses.check({ origin: frame.origin, deviceType: 'usb', device }))
ses.emit('usb-device-revoked', event, { origin: child.origin, device })

const first = request('hid')
const second = request('hid', child)
ses.emit('hid-device-removed', event, { frame: child, device })
assert.equal(overlays.get(first).devices.length, 1)
assert.equal(overlays.get(second).devices.length, 0)
wc.emit('did-start-navigation', { frame: child, isSameDocument: true })
assert(overlays.has(second))
wc.emit('did-start-navigation', { frame: child, isSameDocument: false })
assert(!overlays.has(second))
assert(overlays.has(first))
assert.equal(wc.listenerCount('did-start-navigation'), 0)
choose(second)
visible = false
choose(first)
assert.deepEqual(replies.splice(0), [null, null])
assert(!ses.check({ origin: frame.origin, deviceType: 'hid', device }))
visible = true

const queued = Array.from({ length: 32 }, () => request('hid', child))
for (const event of ['did-start-navigation', 'render-process-gone', 'destroyed']) assert.equal(wc.listenerCount(event), 1)
wc.emit('render-process-gone')
for (const id of queued) choose(id)
assert.deepEqual(replies.splice(0), queued.map(() => null))
assert.equal(overlays.size, 0)
for (const event of ['did-start-navigation', 'render-process-gone', 'destroyed']) assert.equal(wc.listenerCount(event), 0)
assert(!ses.check({ origin: child.origin, deviceType: 'hid', device }))

const usb = request('usb')
ses.emit('usb-device-removed', event, device, wc)
choose(usb)
assert.deepEqual(replies.splice(0), [undefined])
const before = opens
for (let i = 0; i < 5; i++) wc.emit('select-bluetooth-device', event, [device], reply)
assert.equal(opens, before + 1)
const scan = [...overlays.keys()][0]
const prior = overlays.get(scan).devices[0].id
wc.emit('select-bluetooth-device', event, [], reply)
assert.equal(opens, before + 2)
wc.emit('select-bluetooth-device', event, [device], reply)
assert.notEqual(overlays.get(scan).devices[0].id, prior)
choose(scan, prior)
assert.deepEqual(replies.splice(0), [''])
choose(request('bluetooth'))
assert.deepEqual(replies.splice(0), ['test'])
request('bluetooth')
api.cancelDeviceChoosers(wc)
api.cancelDeviceChoosers(wc)
assert.deepEqual(replies, [''])
assert.equal(overlays.size, 0)
assert.equal(watchers.size, 0)
console.log('Device defaults, grants, revocation, frame isolation, stale selections and scan updates passed')
