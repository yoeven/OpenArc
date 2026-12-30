// Run from the repository root. Real tab event handlers and SQLite, with no browser or files on disk.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { DatabaseSync } = require('node:sqlite')
const ts = require('typescript')

const databases = []
const timers = new Set()
const state = { tabs: {} }
const mocks = {
  electron: { app: Object.assign(new EventEmitter(), { getPath: () => 'fixture' }) },
  'node:fs': { mkdirSync() {}, rmSync() {}, readdirSync: () => [] },
  'node:sqlite': { DatabaseSync: class extends DatabaseSync {
    constructor() {
      super(':memory:')
      databases.push(this)
    }
    close() {
      this.titlesAtClose = this.prepare('SELECT title FROM history').all().map(row => row.title)
      super.close()
    }
  } },
  './store': { store: { state, patchTab: (id, fields) => Object.assign(state.tabs[id], fields) } },
  './shortcuts': { watchShortcuts() {} },
  './webPrompt': { setupWebPrompt() {} }
}
function schedule(run) {
  const timer = { run, unref() { return this } }
  timers.add(timer)
  return timer
}
function load(name) {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exp = {}
  new Function('exports', 'require', 'setTimeout', 'clearTimeout', js)(
    exp, id => mocks[id] ?? (id.startsWith('node:') ? require(id) : {}), schedule, timer => timers.delete(timer)
  )
  return (mocks['./' + name] = exp)
}
load('pageIpc')
const { profileHistory, dropProfileHistory } = load('history')
const { tabs } = load('tabs')
const url = 'https://fixture.test/'
function page(id, windowScope = null) {
  const wc = Object.assign(new EventEmitter(), {
    id, ipc: new EventEmitter(), mainFrame: {}, session: { isPersistent: () => windowScope === null },
    getURL: () => url, setWindowOpenHandler() {}, send: () => assert.fail('Unexpected private icon request')
  })
  state.tabs[id] = { profileId: 'default', url, windowScope, webContentsId: id }
  const view = { webContents: wc }
  tabs.views.set(id, view)
  tabs.wire(id, view)
  return wc
}
const history = profileHistory('default')
history.recordVisit(url, 'Initial', null)
const changes = () => databases[0].prepare('SELECT total_changes() AS n').get().n
const initial = changes()
const wc = page(1)
for (let i = 0; i < 1000; i++) {
  wc.emit('page-title-updated', {}, 'Title ' + i)
  wc.emit('page-favicon-updated', {}, [url + i + '.ico'])
}
assert.equal(state.tabs[1].title, 'Title 999')
assert.equal(state.tabs[1].favicon, url + '999.ico')
assert.equal(changes(), initial)
assert.equal(timers.size, 1)
const timer = [...timers][0]
wc.emit('page-title-updated', {}, 'Final title')
assert.ok(timers.has(timer), 'More title changes must not postpone the write')
timer.run()
assert.equal(timers.size, 0)
assert.equal(changes(), initial + 1)
assert.equal(history.historyFor(url).title, 'Final title')
assert.equal(history.historyFor(url).favicon, url + '999.ico')
wc.emit('page-title-updated', {}, 'Final title')
wc.emit('page-favicon-updated', {}, ['data:image/png;base64,' + 'A'.repeat(131072)])
assert.equal(state.tabs[1].favicon, null)
assert.equal(history.historyFor(url).favicon, url + '999.ico')
assert.equal(changes(), initial + 1, 'Identical metadata rewrote the row')

const privatePage = page(2, 7)
privatePage.emit('page-title-updated', {}, 'Private title')
privatePage.emit('page-favicon-updated', {}, ['data:image/png;base64,' + 'A'.repeat(131072)])
tabs.failedLoads.add(1)
wc.emit('page-title-updated', {}, 'Error page')
wc.emit('page-favicon-updated', {}, [url + 'error.ico'])
tabs.failedLoads.delete(1)
assert.equal(timers.size, 0)
assert.equal(history.historyFor(url).title, 'Final title')

wc.emit('page-title-updated', {}, 'Visible immediately')
assert.equal(history.listHistory({ query: 'immediately' })[0].title, 'Visible immediately')
wc.emit('page-title-updated', {}, 'Before next commit')
wc.emit('page-favicon-updated', {}, [url + 'before.ico'])
history.recordVisit(url, 'Next commit', null)
assert.equal(history.historyFor(url).title, 'Next commit')
assert.equal(history.historyFor(url).favicon, url + 'before.ico')
assert.equal(history.visitsFor(url).length, 2)
wc.emit('page-title-updated', {}, 'To erase')
history.deleteHistory({ all: true })
assert.equal(timers.size, 0)
assert.equal(databases.length, 2, 'Clearing all history must start a new file')
history.recordVisit(url, 'After erase', null)
assert.equal(history.historyFor(url).title, 'After erase')
for (let i = 0; i < 32; i++) history.updateVisit(url + i, { title: 'Missing visit' })
assert.equal(timers.size, 0, 'The per-profile queue did not drain at its bound')
assert.equal(history.listHistory({}).length, 1)
const work = profileHistory('work')
work.recordVisit(url, 'Work', null)
work.updateVisit(url, { title: 'Pending' })
assert.equal(history.historyFor(url).title, 'After erase')
assert.equal(timers.size, 1)
dropProfileHistory('work')
work.updateVisit(url, { title: 'Too late' })
assert.deepEqual(databases[2].titlesAtClose, ['Work'])
assert.equal(timers.size, 0)
assert.equal(databases.length, 3)
wc.emit('page-title-updated', {}, 'On quit')
mocks.electron.app.emit('will-quit')
assert.equal(timers.size, 0)
assert.deepEqual(databases[1].titlesAtClose, ['On quit'])
console.log('Page metadata checks passed')
