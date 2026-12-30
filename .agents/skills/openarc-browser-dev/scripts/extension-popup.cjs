// Exercise both shipped PopupView bundles without opening native windows or invoking an extension.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

async function check(path, esm) {
  const source = readFileSync(path, 'utf8')
  const start = source.indexOf('var _PopupView = class')
  const end = source.indexOf('var PopupView = _PopupView', start)
  assert(start > 0 && end > start, 'Check the current extension adapter source')
  const area = { x: -1280, y: 27, width: 1280, height: 765 }
  let load, useFallback, preferred
  const screen = {
    getDisplayNearestPoint(point) {
      assert(point.x >= area.x && point.x < 0 && point.y > 0)
      return { workArea: area }
    }
  }
  const windows = []
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.bounds = { x: area.x, y: area.y, width: 800, height: 600 }
      this.webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => !!this.destroyed,
        isDevToolsOpened: () => false,
        loadURL: () => load(),
        executeJavaScript: () => {
          useFallback++
          return Promise.resolve({ width: 277, height: 339 })
        }
      })
      windows.push(this)
    }
    getBounds() { return { ...this.bounds } }
    getContentBounds() { return { ...this.bounds, height: this.bounds.height - 28 } }
    setContentSize(width, height) { Object.assign(this.bounds, { width, height: height + 28 }) }
    setBounds(bounds) { Object.assign(this.bounds, bounds) }
    isDestroyed() { return !!this.destroyed }
    show() {
      assert(!this.destroyed)
      this.shown = (this.shown || 0) + 1
    }
    destroy() {
      this.destroyed = true
      this.emit('closed')
    }
  }
  const bindings = { EventEmitter, import_node_events: { EventEmitter }, import_electron2: { BrowserWindow, screen }, BrowserWindow2: BrowserWindow, screen, getAllWindows: () => [], supportsPreferredSize: () => true, d: () => {} }
  const Popup = Function(...Object.keys(bindings), source.slice(start, end) + '\nreturn _PopupView')(...Object.values(bindings))
  const parent = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    getBounds: () => ({ x: -1270, y: 50, width: 1240, height: 720 }),
    getContentBounds: () => ({ x: -1270, y: 78, width: 1240, height: 692 })
  })
  const open = (x = 300, y = 120, alignment = 'bottom left') => new Popup({ parent, extensionId: 'fixture', anchorRect: { x, y, width: 24, height: 28 }, alignment })
  const size = (width, height) => windows.at(-1).webContents.emit('preferred-size-changed', {}, { width, height })
  const verify = (width, height) => {
    const win = windows.at(-1)
    const rect = win.getBounds()
    assert.equal(rect.width, width)
    assert.equal(rect.height, height + 28)
    assert.equal(win.shown, 1)
    assert(rect.x >= area.x && rect.x + rect.width <= area.x + area.width && rect.y >= area.y && rect.y + rect.height <= area.y + area.height)
  }
  useFallback = 0
  load = async () => size(344, 370)
  const first = open(5, 680)
  await first.whenReady()
  verify(344, 370)
  size(950, 720)
  verify(800, 600)
  assert.equal(useFallback, 0)
  assert.equal(windows[0].options.title, '')
  assert.equal(windows[0].options.resizable, false)
  let prevented = 0
  const key = (flags) => windows[0].webContents.emit('before-input-event', { preventDefault: () => prevented++ }, { type: 'keyDown', key: 'Escape', ...flags })
  key({ isComposing: true })
  key({ meta: true })
  assert.equal(first.isDestroyed(), false)
  key({})
  assert.equal(prevented, 1)
  assert.equal(first.isDestroyed(), true)
  assert.equal(parent.listenerCount('closed'), 0)

  load = async () => {}
  const second = open(1180, 40, 'bottom right')
  await second.whenReady()
  verify(277, 339)
  assert.equal(useFallback, 1)
  size(82, 30)
  verify(82, 30)
  second.destroy()

  load = () => new Promise((resolve, reject) => { preferred = reject })
  const closing = open()
  const loading = windows.at(-1)
  parent.emit('closed')
  preferred(Error('Disposed'))
  await closing.whenReady()
  size(300, 300)
  assert.equal(loading.shown, undefined)
  assert.equal(loading.destroyed, true)
  assert.equal(parent.listenerCount('closed'), 0)

  // A page that moves on before its first load ends rejects that load. The popup stays.
  const moved = () => Object.assign(Error('ERR_ABORTED (-3)'), { code: 'ERR_ABORTED' })
  load = async () => { throw moved() }
  const redirected = open()
  await redirected.whenReady()
  verify(277, 339)
  redirected.destroy()
  load = async () => {
    size(260, 180)
    throw moved()
  }
  const measured = open()
  await measured.whenReady()
  verify(260, 180)
  measured.destroy()
  load = async () => { throw Object.assign(Error('ERR_FILE_NOT_FOUND (-6)'), { code: 'ERR_FILE_NOT_FOUND' }) }
  const { error } = console
  const reported = []
  console.error = err => reported.push(err.code)
  const missing = open()
  await missing.whenReady().finally(() => { console.error = error })
  assert.deepEqual(reported, ['ERR_FILE_NOT_FOUND'])
  assert.equal(windows.at(-1).shown, undefined)
  missing.destroy()

  area.width = 640
  area.height = 416
  load = async () => size(800, 600)
  const narrow = open(25, 200)
  await narrow.whenReady()
  verify(640, 388)
  narrow.destroy()
  console.log(esm ? 'ESM' : 'CJS', 'popup sizing, fallback, negative display origins, compact work area, redirect and close during load passed')
}

const root = process.argv[2] || 'node_modules/electron-chrome-extensions'
Promise.all(['dist/cjs/index.js', 'dist/esm/index.mjs'].map((file, i) => check(join(root, file), i))).catch(err => {
  console.error(err)
  process.exitCode = 1
})
