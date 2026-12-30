// Exercise the real app event handlers with fake windows and a manually advanced clock.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const app = new EventEmitter()
const painted = []
const windows = []
const BaseWindow = { getAllWindows: () => windows }
class WebContentsView {
  constructor(name, flags = {}) {
    this.children = []
    this.getVisible = () => !flags.hidden
    this.webContents = {
      isDestroyed: () => !!flags.destroyed,
      isCrashed: () => !!flags.crashed,
      invalidate() {
        if (flags.closing) throw Error('Native view closed')
        painted.push(name)
      }
    }
  }
}
const group = (...children) => ({ children, getVisible: () => true })
function add(contentView, flags = {}) {
  const win = { contentView, isDestroyed: () => !!flags.closed, isVisible: () => !flags.hidden, isMinimized: () => !!flags.minimized }
  windows.push(win)
  return win
}
const schedule = tasks => fn => {
  const timer = { fn, unref() { return this } }
  tasks.add(timer)
  return timer
}
const drain = tasks => {
  for (const task of [...tasks]) if (tasks.delete(task)) task.fn()
}
const immediates = new Set()
const timers = new Set()
const source = readFileSync('src/main/gpuRecovery.ts', 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const mod = {}
Function('exports', 'require', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', code)(
  mod, () => ({ app, BaseWindow, WebContentsView }), schedule(immediates), id => immediates.delete(id), schedule(timers), id => timers.delete(id)
)
mod.watchGpuRecovery()
const lost = (reason, type = 'GPU') => app.emit('child-process-gone', {}, { type, reason, exitCode: 1 })
const update = () => app.emit('gpu-info-update')
const verify = (...views) => {
  drain(immediates)
  assert.deepEqual(painted.splice(0), views)
}

const shell = add(group(new WebContentsView('shell'), new WebContentsView('left'), new WebContentsView('right')))
add(group(
  new WebContentsView('unavailable', { crashed: true }), new WebContentsView('old', { destroyed: true }),
  new WebContentsView('closing', { closing: true }), new WebContentsView('hidden', { hidden: true }),
  group(new WebContentsView('sibling'))
))
add(new WebContentsView('popup'))
for (const flag of ['closed', 'hidden', 'minimized']) add(new WebContentsView(flag), { [flag]: true })

update()
lost('clean-exit')
for (const type of ['Utility', 'Zygote', 'Sandbox helper', 'Unknown']) lost('crashed', type)
assert.equal(timers.size + immediates.size, 0)
for (let i = 0; i < 100; i++) lost('crashed')
assert.equal(immediates.size, 1)
assert.equal(timers.size, 1)
assert.deepEqual(painted, [])
verify('shell', 'sibling', 'popup')
shell.contentView = group(new WebContentsView('replacement'))
for (let i = 0; i < 100; i++) update()
verify('replacement', 'sibling', 'popup')
assert.equal(timers.size, 0)
update()
verify()

for (const reason of ['abnormal-exit', 'oom', 'memory-eviction', 'launch-failed', 'integrity-failure', 'killed']) {
  lost(reason)
  verify('replacement', 'sibling', 'popup')
  drain(timers)
  verify('replacement', 'sibling', 'popup')
  assert.equal(timers.size + immediates.size, 0)
}

lost('killed')
update()
verify('replacement', 'sibling', 'popup')
lost('crashed')
app.emit('quit')
assert.equal(app.listenerCount('child-process-gone') + app.listenerCount('gpu-info-update'), 0)
assert.equal(timers.size + immediates.size, 0)
console.log('GPU process filtering, native repaint, fallback, burst coalescing, stale views and shutdown passed')
