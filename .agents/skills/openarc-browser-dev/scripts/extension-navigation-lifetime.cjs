// Synthetic frame trees and real webNavigation handlers. No browser or profile.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const { test } = require('node:test')
const ts = require('typescript')

const { outputText } = ts.transpileModule(readFileSync('src/main/extapi/navigation.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
})

function fixture() {
  const ses = {}
  const wc = Object.assign(new EventEmitter(), { session: ses, id: 1, navigationHistory: { getActiveIndex: () => 0, length: () => 1 } })
  const frames = new Set()
  const handlers = {}
  const events = []
  let routingId = 0
  let scans = 0
  let listening = true
  let state
  class States extends WeakMap {
    set(key, value) {
      assert.equal(key, wc)
      state = value
      return super.set(key, value)
    }
  }
  const add = (node, parent = wc.mainFrame) => {
    const frame = Object.assign(new EventEmitter(), {
      frameTreeNodeId: node, routingId: ++routingId, processId: routingId + 10, parent,
      url: 'https://fixture.invalid/' + node, isDestroyed() { return !!this.destroyed }
    })
    frames.add(frame)
    wc.emit('frame-created', {}, { frame })
    return frame
  }
  const main = wc.mainFrame = add(1, null)
  Object.defineProperty(main, 'framesInSubtree', { get() {
    scans++
    if (wc.unavailable) throw Error('Frame tree temporarily unavailable')
    return [...frames]
  } })
  const deps = {
    electron: { webFrameMain: { fromId: (pid, rid) => [...frames].find(f => f.processId === pid && f.routingId === rid) } },
    '@shared/urls': { chromeUrlFor: url => url, shownUrl: tab => tab.url },
    '../tabs': { tabs: { allWebContents: () => [wc, { session: {} }] } }
  }
  const mod = {}
  Function('exports', 'require', 'WeakMap', outputText)(mod, name => deps[name] ?? {}, States)
  mod.setupNavigation({
    ses, own() {}, track() {}, internals: { ctx: { store: new EventEmitter() } },
    handle: (name, fn) => { handlers[name] = fn }, listened: () => listening,
    send: (_, event, details) => events.push({ event, ...details })
  }, { contents: id => id === wc.id ? wc : undefined })
  const start = frame => wc.emit('did-start-navigation', { frame, isMainFrame: frame === main, url: frame.url })
  const commit = frame => wc.emit('did-frame-navigate', {}, frame.url, 200, 'OK', frame === main, frame.processId, frame.routingId)
  const fail = frame => wc.emit('did-fail-provisional-load', {}, -3, 'ERR_ABORTED', frame.url, false, frame.processId, frame.routingId)
  const fragment = frame => wc.emit('did-navigate-in-page', {}, frame.url + '#part', false, frame.processId, frame.routingId)
  const lookup = frameId => handlers['webNavigation.getFrame']({}, { tabId: wc.id, frameId })
  return { wc, main, frames, state, events, add, start, commit, fail, fragment, lookup, scans: () => scans, mute: () => { listening = false } }
}

test('continuous transient frames release pending, committed, in-page and failed rows while preserving live navigation', () => {
  const { wc, main, frames, state, events, add, start, commit, fail, fragment, lookup, scans } = fixture()
  start(main)
  commit(main)
  const child = add(2)
  start(child)
  commit(child)
  start(child)
  wc.emit('did-redirect-navigation', { frame: child })
  const nested = add(3, child)
  fail(nested)
  const advance = [start, commit, fail, fragment]
  for (let id = 4; id < 2004; id++) {
    const temporary = add(id)
    advance[id % advance.length](temporary)
    frames.delete(temporary)
    assert.ok(state.pending.size + state.urls.size + state.failed.size <= 64)
  }
  assert.ok(scans() > 0 && scans() < 100, 'Cleanup must batch work even when loading never finishes')
  const before = events.length
  frames.delete(child)
  const replacement = add(2)
  nested.parent = replacement
  wc.emit('did-stop-loading')
  assert.equal(events.length, before)
  assert.deepEqual([...state.pending.keys()], [2])
  assert.deepEqual([...state.urls.keys()], [1, 2])
  assert.deepEqual([...state.failed], [3])
  assert.equal(lookup(3).errorOccurred, true)
  assert.equal(lookup(4), null)
  commit(replacement)
  assert.equal(events.at(-1).transitionType, 'manual_subframe')
  assert.deepEqual(events.at(-1).transitionQualifiers, ['server_redirect'])
  fragment(replacement)
  assert.equal(events.at(-1).event, 'webNavigation.onReferenceFragmentUpdated')
  commit(nested)
  assert.equal(lookup(3).errorOccurred, false)
  nested.emit('dom-ready')
  wc.emit('did-frame-finish-load', {}, false, nested.processId, nested.routingId)
  assert.deepEqual(events.slice(-3).map(e => [e.event, e.frameId, e.parentFrameId]), [
    ['webNavigation.onCommitted', 3, 2], ['webNavigation.onDOMContentLoaded', 3, 2], ['webNavigation.onCompleted', 3, 2]
  ])
})

test('large live trees survive cleanup and a transient snapshot failure', () => {
  const { wc, state, add, commit, scans } = fixture()
  const live = Array.from({ length: 512 }, (_, i) => add(i + 2))
  for (const frame of live) commit(frame)
  assert.ok(scans() < 10)
  wc.unavailable = true
  wc.emit('did-stop-loading')
  assert.equal(state.urls.size, live.length)
  wc.unavailable = false
  live[0].detached = true
  live[1].destroyed = true
  live[2].isDestroyed = () => { throw Error('Frame removed during snapshot') }
  wc.emit('did-stop-loading')
  assert.deepEqual([...state.urls.keys()], live.slice(3).map(frame => frame.frameTreeNodeId))
})

test('failed rows stay bounded without listeners and a top navigation still clears every row', () => {
  const { wc, main, frames, state, events, add, start, commit, fail, mute, lookup } = fixture()
  commit(add(2))
  start(add(3))
  mute()
  const before = events.length
  const live = add(4)
  fail(live)
  for (let i = 5; i < 505; i++) {
    const frame = add(i)
    start(frame)
    fail(frame)
    frames.delete(frame)
  }
  assert.ok(state.failed.size <= 32)
  wc.emit('did-stop-loading')
  assert.deepEqual([...state.failed], [4])
  assert.equal(lookup(4).errorOccurred, true)
  start(main)
  assert.equal(state.pending.size + state.urls.size + state.failed.size, 0)
  assert.equal(events.length, before)
})
