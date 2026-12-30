// Run in Node from the repository root. Exercise key release races without posting keys.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const timers = new Set()
const after = (callback, ms) => {
  assert.equal(ms, 1500)
  timers.add(callback)
  return callback
}
const mocks = {
  './tabs': { tabs: { view: () => ({ webContents: { getURL: () => 'openarc://test' } }) } },
  './store': { store: { onChange() {} } },
  './nativeWindows': { nativeWindowId: win => win.id, nativeWindows: () => ({ handlingEscape: id => id === 1 }) }
}
const source = ts.transpileModule(readFileSync('src/main/windows.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const controller = {}
Function('exports', 'require', 'setTimeout', 'clearTimeout', source)(controller, name => mocks[name] ?? {}, after, callback => timers.delete(callback))

function exit(transition = 'active', id = 1) {
  const calls = []
  const wc = Object.assign(new EventEmitter(), { isDestroyed: () => false, isFocused: () => true })
  const win = Object.assign(new EventEmitter(), {
    id, isDestroyed: () => false, isFocused: () => true, isFullScreen: () => true, setFullScreen: value => calls.push(value)
  })
  const w = Object.assign(Object.create(controller.BrowserWindowController.prototype), {
    win, attached: new Map([['video', { webContents: wc, getVisible: () => true }]]),
    htmlFullscreenTab: 'video', htmlNativeTransition: transition, focusedTabId: () => 'video',
    layoutFullscreenPages() {}, huds: new Map()
  })
  w.setHtmlFullscreen('video', false)
  assert.equal(w.htmlFullscreenTab, null)
  const clean = () => {
    assert.equal(timers.size, 0)
    assert.equal(wc.eventNames().length, 0)
    assert.equal(win.eventNames().length, 0)
    assert.equal(w.cancelHtmlEscapeWait ?? null, null)
  }
  const key = (type, key = 'Escape') => wc.emit('before-input-event', {}, { type, key })
  return { w, wc, win, clean, calls, key }
}

for (const reason of ['keyup', 'blur', 'destroyed', 'timeout']) {
  const { wc, clean, calls, key } = exit()
  const [late] = timers
  key('keyDown')
  key('keyUp', 'Enter')
  assert.deepEqual(calls, [])
  if (reason === 'timeout') late()
  else if (reason === 'keyup') key('keyUp')
  else wc.emit(reason)
  clean()
  late()
  assert.deepEqual(calls, [false])
}

const renewed = exit()
const [late] = timers
renewed.w.setHtmlFullscreen('video', true)
renewed.clean()
renewed.key('keyUp')
late()
assert.equal(renewed.w.htmlFullscreenTab, 'video')
assert.deepEqual(renewed.calls, [])

const early = exit('entering')
early.w.htmlNativeTransition = 'active'
early.w.syncHtmlWindow()
assert.deepEqual(early.calls, [])
early.key('keyUp')
early.clean()
assert.deepEqual(early.calls, [false])

const existing = exit(null)
existing.clean()
assert.deepEqual(existing.calls, [])
const otherWindow = exit('active', 2)
otherWindow.clean()
assert.deepEqual(otherWindow.calls, [false])
console.log('Fullscreen Escape release, blur, destruction, timeout, stale session, early exit, existing fullscreen and foreign window passed')
