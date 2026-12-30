// Synthetic device objects only. No browser, hardware or platform permissions.
const assert = require('node:assert/strict')
const { EventEmitter, getEventListeners } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const compile = path => ts.transpileModule(readFileSync(path, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
}).outputText

const timers = new Set()
const interval = check => {
  const timer = { check, unref() { return this } }
  timers.add(timer)
  return timer
}
const modules = {
  electron: { app: new EventEmitter() },
  './pip': { pip: { isActive: () => false } },
  './profiles': { hasActiveDownload: () => false }
}
const core = {}
Function('exports', 'require', 'setInterval', 'clearInterval', compile('src/main/tabs.ts'))(
  core, name => modules[name] ?? {}, interval, timer => timers.delete(timer))
const tabs = core.tabs
const top = { origin: 'https://top.example', isDestroyed: () => false }
top.top = top
const frame = { ...top, parent: top, origin: 'https://other.example' }
const wc = { mainFrame: top, isDestroyed: () => false, isBeingCaptured: () => false, isLoadingMainFrame: () => false }
tabs.views.set('tab', { webContents: wc })
tabs.get = () => ({ recording: null })
const active = value => assert.equal(tabs.activityBlocker('tab'), value ? 'connected device' : null)
const hooks = compile('src/preload/liveState.ts')
function documentDevices(owner) {
  const navigator = { usb: new EventTarget(), hid: new EventTarget() }
  class Peripheral extends EventTarget {
    async open(options) {
      if (this.failure) throw this.failure
      this.options = options
    }
    async close() {
      if (this.failure) throw this.failure
    }
    async forget() {}
  }
  const page = {
    USBDevice: class extends Peripheral {},
    HIDDevice: class extends Peripheral {},
    SerialPort: class extends Peripheral {},
    BluetoothRemoteGATTServer: class {
      device = new EventTarget()
      async connect() { return this }
      disconnect() {}
    },
    HID: class { async requestDevice() { return [new page.HIDDevice()] } }
  }
  const install = Function('require', 'exports', 'window', 'navigator', hooks + '\nreturn installPageHooks')(() => ({}), {}, page, navigator)
  install((camera, microphone, sharing, device) => {
    tabs.setLiveState('tab', owner, { camera, microphone, sharing, device })
  }, true)
  return { page, navigator }
}

async function check() {
  const { page, navigator } = documentDevices(top)
  const [chosen] = await new page.HID().requestDevice()
  active(false)
  const failure = Error('test error')
  chosen.failure = failure
  await assert.rejects(chosen.open(), error => error === failure)
  active(false)
  chosen.failure = null
  await chosen.open()
  active(true)
  chosen.failure = failure
  await assert.rejects(chosen.close(), error => error === failure)
  active(true)
  await chosen.forget()
  active(false)
  assert.equal(getEventListeners(navigator.hid, 'disconnect').length, 0)

  for (const [api, service] of [['USBDevice', 'usb'], ['HIDDevice', 'hid'], ['SerialPort']]) {
    const first = new page[api]()
    const second = new page[api]()
    const options = { baudRate: 9600 }
    assert.equal(await first.open(options), undefined)
    assert.equal(first.options, options)
    await second.open()
    const source = service ? navigator[service] : first
    const unplug = () => source.dispatchEvent(Object.assign(new Event('disconnect'), { device: first }))
    unplug()
    active(true)
    await second.close()
    active(false)
    assert.equal(getEventListeners(source, 'disconnect').length, 0)
    await first.open()
    active(true)
    unplug()
    active(false)
    assert.equal(getEventListeners(source, 'disconnect').length, 0)
  }
  const gatt = new page.BluetoothRemoteGATTServer()
  assert.equal(await gatt.connect(), gatt)
  active(true)
  assert.equal(gatt.disconnect(), undefined)
  active(false)
  assert.equal(getEventListeners(gatt.device, 'gattserverdisconnected').length, 0)
  await gatt.connect()
  gatt.device.dispatchEvent(new Event('gattserverdisconnected'))
  active(false)
  assert.equal(getEventListeners(gatt.device, 'gattserverdisconnected').length, 0)

  const usb = new page.USBDevice()
  Object.defineProperty(navigator, 'usb', { get() { throw Error('page getter') } })
  assert.equal(await usb.open(), undefined)
  active(true)
  await usb.close()
  active(false)

  const embedded = documentDevices(frame)
  const port = new embedded.page.SerialPort()
  await port.open()
  active(true)
  assert.equal(timers.size, 1)
  await gatt.connect()
  await port.close()
  active(true)
  assert.equal(timers.size, 0)
  await port.open()
  gatt.disconnect()
  active(true)
  frame.detached = true
  for (const timer of timers) timer.check()
  active(false)
  assert.equal(timers.size, 0)
  console.log('Device activity follows successful opens, overlapping connections, close, forget, unplug and frame removal')
}

check().catch(error => {
  console.error(error)
  process.exitCode = 1
})
