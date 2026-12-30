// From the repo root. Chromium's open tabs from synthetic session files, plain and encrypted. No browser or Keychain.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')
const session = require('./session-file.cjs')
const load = (name, mocks) => {
  const exports = {}
  const js = ts.transpileModule(fs.readFileSync('src/main/' + name + '.ts', 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  new Function('exports', 'require', js)(exports, id => mocks[id] ?? require(id))
  return exports
}
const { readOpenTabs } = load('chromiumSession', { './chromiumCrypto': load('chromiumCrypto', { electron: {} }) })
const root = fs.mkdtempSync(join(require('node:os').tmpdir(), 'oa-tabs-'))
const { record, ints, page, window: win, complete } = session
let profiles = 0
const profile = () => join(root, String(profiles++))
const urls = result => result.tabs.map(tab => new URL(tab.url).pathname.slice(1))
const read = (records, options) => {
  const dir = profile()
  session.write(dir, records, options)
  return readOpenTabs(dir)
}
const site = (path, title) => ['https://site.test/' + path, title]
const place = (window, tab, index) => [record(0, ints(window, tab)), record(2, ints(tab, index))]

try {
  const none = profile()
  assert.deepEqual(readOpenTabs(none), { tabs: [], locked: false, failed: false })

  const two = read(session.windows([
    { tabs: [{ pages: [site('mail', 'Mäil 邮件')], pinned: true }, { pages: [site('old'), site('current', 'Current'), site('forward')], current: 1 }, { pages: [['chrome://newtab/', 'New Tab']] }, { pages: [['file:///private/tmp/x', 'x']] }] },
    { type: 1, tabs: [{ pages: [site('popup')] }] },
    { type: 2, tabs: [{ pages: [site('app')] }] },
    { tabs: [{ pages: [site('second')] }, { pages: [site('second')] }] }
  ]))
  assert.deepEqual(urls(two), ['mail', 'current', 'second', 'second'], 'Only the page each tab shows, in window and tab order')
  assert.deepEqual(two.tabs[0], { url: 'https://site.test/mail', title: 'Mäil 邮件', pinned: true })
  assert.ok(!two.tabs[1].pinned && !two.failed)

  // Everything after the marker is what changed while the browser ran.
  const closed = Buffer.alloc(16)
  const close = (id, target) => record(id, Buffer.concat([ints(target, 0), closed.subarray(8)]))
  const base = [win(1), ...place(1, 2, 0), page(2, 0, ...site('a')), ...place(1, 3, 1), page(3, 0, ...site('b')), win(4), ...place(4, 5, 0), page(5, 0, ...site('c')), complete]
  assert.deepEqual(urls(read(base)), ['a', 'b', 'c'])
  assert.deepEqual(urls(read([...base, close(16, 2)])), ['b', 'c'], 'Closed tab')
  assert.deepEqual(urls(read([...base, close(17, 4)])), ['a', 'b'], 'Closed window')
  assert.deepEqual(urls(read([...base, record(2, ints(3, 0)), record(2, ints(2, 1))])), ['b', 'a', 'c'], 'Reordered tabs')
  assert.deepEqual(urls(read([...base, record(0, ints(4, 2)), record(2, ints(2, 1))])), ['b', 'c', 'a'], 'Tab moved to another window')
  assert.deepEqual(urls(read([...base, record(200, Buffer.alloc(40)), record(6, ints(9)), record(7), close(16, 3)])), ['a', 'c'], 'Skip unknown and damaged records')
  const history = [win(1), ...place(1, 2, 0), ...['a', 'b', 'c', 'd'].map((name, i) => page(2, i, ...site(name))), record(7, ints(2, 3)), complete]
  assert.deepEqual(urls(read([...history, record(24, ints(2, 0, 2))])), ['d'])
  assert.deepEqual(urls(read([...history, record(7, ints(2, 2)), record(11, ints(2, 2))])), ['c'])
  assert.deepEqual(urls(read([...history, record(5, ints(2, 2))])), ['b'])

  assert.deepEqual(urls(read(base, { tail: Buffer.from([40, 0, 6, 1]) })), ['a', 'b', 'c'], 'A running browser can be halfway through a record')
  const damaged = read(base, { version: 9 })
  assert.deepEqual([damaged.tabs.length, damaged.failed], [0, true])

  // The newest whole file wins. One without its marker was never finished.
  const restarted = profile()
  const now = Date.now()
  session.write(restarted, base, { time: now - 5000 })
  session.write(restarted, history.slice(0, -1), { time: now })
  fs.writeFileSync(join(restarted, 'Sessions/Tabs_99999999999999999'), 'recently closed')
  fs.symlinkSync('/dev/zero', join(restarted, 'Sessions/Session_99999999999999999'))
  assert.deepEqual(urls(readOpenTabs(restarted)), ['a', 'b', 'c'])
  session.write(restarted, history, { time: now + 1000 })
  assert.deepEqual(urls(readOpenTabs(restarted)), ['d'])

  // Chromium is moving these files behind its Keychain key. It writes both copies first.
  const password = 'fixture'
  const both = profile()
  session.write(both, base, { time: now })
  session.write(both, base, { time: now + 400, password })
  assert.deepEqual([urls(readOpenTabs(both)), readOpenTabs(both).locked], [['a', 'b', 'c'], false], 'No Keychain question while a plain copy is current')
  const moved = profile()
  session.write(moved, base, { time: now - 86400000 })
  session.write(moved, history, { time: now, password })
  assert.deepEqual(readOpenTabs(moved), { tabs: [], locked: true, failed: false }, 'Never fall back to last month’s tabs')
  assert.deepEqual(urls(readOpenTabs(moved, session.key(password))), ['d'])
  assert.deepEqual(readOpenTabs(moved, session.key('other')), { tabs: [], locked: false, failed: true })
  console.log('Passed open tabs: windows, order, current page, pins, closed and moved tabs, popups, damaged and unfinished files, encrypted copies')
} finally {
  fs.rmSync(root, { recursive: true, force: true })
}
