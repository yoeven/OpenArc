// Exercise the real storage gates with synthetic Electron identities and independent clocks.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

let wall = 1_700_000_000_000
let ticks = 1000
const modules = { tldts: require('tldts') }
function load(path) {
  const source = readFileSync('src/' + path + '.ts', 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const exports = {}
  new Function('exports', 'require', 'Date', 'performance', code)(exports, id => modules[id], { now: () => wall }, { now: () => ticks })
  return exports
}
modules['./cookiePatterns'] = load('shared/cookiePatterns')
modules['@shared/domains'] = load('shared/domains')
const {
  recordStorageInteraction, forgetStorageInteraction, canAskForStorage,
  allowDocumentStorage, forgetDocumentStorage, hasDocumentStorage, revokeDocumentStorage
} = load('main/embeddedStorage')

function frame(origin, top) {
  return { origin, top, detached: false, destroyed: false, isDestroyed() { return this.destroyed } }
}
function page(session, origin) {
  const mainFrame = frame(origin)
  mainFrame.top = mainFrame
  return { session, mainFrame, destroyed: false, crashed: false, isDestroyed() { return this.destroyed }, isCrashed() { return this.crashed } }
}
function interact(session, origin) {
  const wc = page(session, origin)
  recordStorageInteraction(wc, wc.mainFrame)
}
function clickAndAsk(wc, child) {
  recordStorageInteraction(wc, child)
  return canAskForStorage(wc, child)
}

const parent = 'https://news.publisher.test'
const origin = 'https://embed.example.test:8443'
const firstParty = 'https://login.example.test'
const wc = page({}, parent)
const other = page({}, parent)
const child = frame(origin, wc.mainFrame)
const sibling = frame(origin, wc.mainFrame)
const otherChild = frame(origin, other.mainFrame)

assert.equal(clickAndAsk(wc, child), false)
interact(wc.session, 'http://login.example.test')
assert.equal(clickAndAsk(wc, child), false, 'scheme mismatch')
interact(wc.session, firstParty)
assert.equal(canAskForStorage(wc, child), false, 'failed request consumed its activation')
recordStorageInteraction(wc, wc.mainFrame)
assert.equal(canAskForStorage(wc, child), false, 'parent click')
assert.equal(clickAndAsk(other, otherChild), false, 'first-party interaction leaked across profiles')
recordStorageInteraction(wc, child)
assert.equal(canAskForStorage(wc, sibling), false)
assert.equal(canAskForStorage(wc, child), true)
assert.equal(canAskForStorage(wc, child), false, 'replayed click')

recordStorageInteraction(other, child)
assert.equal(canAskForStorage(wc, child), false, 'foreign frame recorded')
for (const [object, field] of [[wc, 'destroyed'], [wc, 'crashed'], [child, 'destroyed'], [child, 'detached']]) {
  object[field] = true
  recordStorageInteraction(wc, child)
  object[field] = false
  assert.equal(canAskForStorage(wc, child), false, 'recorded while ' + field)
  recordStorageInteraction(wc, child)
  object[field] = true
  assert.equal(canAskForStorage(wc, child), false, 'prompted after ' + field)
  object[field] = false
  forgetDocumentStorage(child)
}
recordStorageInteraction(wc, child)
child.origin = firstParty
assert.equal(canAskForStorage(wc, child), false, 'frame origin changed')
child.origin = origin
const replacement = page(wc.session, parent)
recordStorageInteraction(wc, child)
child.top = replacement.mainFrame
assert.equal(canAskForStorage(replacement, child), false, 'top document replaced')
child.top = wc.mainFrame

const echo = origin + '/echo'
allowDocumentStorage(child, firstParty, parent)
allowDocumentStorage(child, origin, 'https://other.test')
assert.equal(hasDocumentStorage(child, echo, parent), false, 'mismatched grant')
allowDocumentStorage(child, origin, parent)
assert.equal(hasDocumentStorage(child, echo, parent), true)
assert.equal(hasDocumentStorage(sibling, echo, parent), false)
assert.equal(hasDocumentStorage(otherChild, echo, parent), false)
assert.equal(hasDocumentStorage(child, 'https://embed.example.test/echo', parent), false)
assert.equal(hasDocumentStorage(child, echo, 'https://other.test'), false)
wc.mainFrame.framesInSubtree = [wc.mainFrame, child, sibling]
allowDocumentStorage(sibling, origin, parent)
revokeDocumentStorage(wc, (site, top) => site === origin && top === parent)
assert.equal(hasDocumentStorage(sibling, echo, parent), true)
revokeDocumentStorage(wc, () => false)
assert.equal(hasDocumentStorage(child, echo, parent), false)
assert.equal(hasDocumentStorage(sibling, echo, parent), false)
allowDocumentStorage(child, origin, parent)
for (const [field, value] of [['top', replacement.mainFrame], ['origin', firstParty], ['detached', true], ['destroyed', true]]) {
  const before = child[field]
  child[field] = value
  assert.equal(hasDocumentStorage(child, echo, parent), false, 'document changed ' + field)
  child[field] = before
}
recordStorageInteraction(wc, child)
forgetDocumentStorage(child)
assert.equal(hasDocumentStorage(child, echo, parent), false)
assert.equal(canAskForStorage(wc, child), false)

recordStorageInteraction(wc, child)
ticks += 4999
assert.equal(canAskForStorage(wc, child), true)
recordStorageInteraction(wc, child)
ticks += 5000
assert.equal(canAskForStorage(wc, child), false)
const interactionTime = wall
wall = interactionTime - 1
assert.equal(clickAndAsk(wc, child), false, 'wall clock rolled back')
wall = interactionTime + 30 * 24 * 60 * 60 * 1000 - 1
assert.equal(clickAndAsk(wc, child), true, 'one millisecond before expiry')
wall += 1
assert.equal(clickAndAsk(wc, child), false, '30-day boundary')

const httpChild = frame('http://embed.example.test', wc.mainFrame)
const unrelated = frame('https://unrelated.test', wc.mainFrame)
for (const target of [child, httpChild, unrelated]) {
  interact(wc.session, target.origin)
  assert.equal(clickAndAsk(wc, target), true)
}
interact(other.session, firstParty)
forgetStorageInteraction(wc.session, 'example.test')
assert.equal(clickAndAsk(wc, child), false)
assert.equal(clickAndAsk(wc, httpChild), false)
assert.equal(clickAndAsk(wc, unrelated), true)
assert.equal(clickAndAsk(other, otherChild), true)
forgetStorageInteraction(wc.session)
assert.equal(clickAndAsk(wc, unrelated), false)
assert.equal(clickAndAsk(other, otherChild), true)
console.log('Embedded storage interaction checks passed')
