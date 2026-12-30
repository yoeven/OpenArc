// node --expose-gc .agents/skills/openarc-browser-dev/scripts/renderer-lifetime.cjs
// Synthetic preload checks. No Electron, live pages, extensions or capture devices.
const assert = require('node:assert/strict')
const local = require('node:module').createRequire(process.cwd() + '/package.json')
const ts = local('typescript')
const read = require('node:fs').readFileSync
assert(global.gc, 'Run with node --expose-gc')

function load(name, mocks, globals, extra = '') {
  const source = read('src/preload/' + name + '.ts', 'utf8') + '\n' + extra
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const result = {}
  Function('exports', 'require', ...Object.keys(globals), code)(result, key => mocks[key] || {}, ...Object.values(globals))
  return result
}

async function collected(refs) {
  for (let i = 0; i < 5; i++) {
    await new Promise(resolve => setImmediate(resolve))
    global.gc()
    if (refs.every(ref => !ref.deref())) return
  }
  assert.fail(refs.filter(ref => ref.deref()).length + ' discarded objects retained')
}

async function forms() {
  const events = {}
  const replies = {}
  const submitted = []
  const document = { forms: [] }
  const ipcRenderer = {
    on(name, fn) { replies[name] = fn },
    send(name, value) { if (name === 'autofill-submit') submitted.push(value) }
  }
  class Form {}
  class Input {
    type = 'email'
    value = 'synthetic@example.test'
    isConnected = true
    getAttribute(key) { return key === 'autocomplete' ? 'email' : '' }
    removeAttribute() {}
    getClientRects() { return [{}] }
    getBoundingClientRect() { return {} }
  }
  const globals = {
    process: { isMainFrame: true }, location: { protocol: 'https:' }, document,
    window: { addEventListener(name, fn) { events[name] = fn } },
    HTMLInputElement: Input, HTMLSelectElement: class {}, HTMLTextAreaElement: class {}, HTMLFormElement: Form
  }
  load('autofill', { electron: { ipcRenderer, webFrame: { getZoomFactor: () => 1 } } }, globals).provideAutofill()
  function type() {
    const form = new Form()
    const target = new Input()
    form.elements = [target]
    target.form = form
    events.input({ target, isTrusted: true })
    return form
  }
  document.forms.push(type())
  const removed = Array.from({ length: 200 }, () => new WeakRef(type()))
  assert(replies['autofill-fill'])
  await collected(removed)
  events.pagehide()
  events.pagehide()
  assert.deepEqual(submitted, [[{ email: 'synthetic@example.test' }]])
}

async function extensions() {
  const chrome = { runtime: { id: 'fixture', getManifest: () => ({ manifest_version: 3, permissions: ['contextMenus', 'tts'] }) } }
  const events = {}
  const link = {
    listen(id, name, cb) { events[name] = cb },
    unlisten(id, name) { delete events[name] },
    async invoke(id, name) {
      if (name === 'tts.speak') return { ok: false, error: 'Invalid rate.' }
      return { ok: true, value: name === 'contextMenus.remove' ? ['parent', 'child'] : undefined }
    }
  }
  const { installExtensionApis } = load('extension-compat', {}, { globalThis: { chrome, setTimeout } }, 'export { installExtensionApis }')
  installExtensionApis(link, local('./src/shared/chromeApi.json'), { worker: false, key: 'fixture', kind: 'tab', granted: [] })
  let calls = 0
  const refs = []
  async function exercise() {
    const onclick = () => calls++
    const onEvent = () => calls++
    refs.push(new WeakRef(onclick), new WeakRef(onEvent))
    await new Promise(resolve => chrome.contextMenus.create({ id: 'child', title: 'Test', onclick }, resolve))
    events['contextMenus.onClicked']({ menuItemId: 'child' })
    assert.equal(await chrome.contextMenus.remove('parent'), undefined)
    events['contextMenus.onClicked']({ menuItemId: 'child' })
    await assert.rejects(chrome.tts.speak('test', { rate: -1, onEvent }), /Invalid rate/)
    events['tts.onEvent']('fixture:1', { type: 'start' })
  }
  await exercise()
  assert.equal(calls, 1)
  await collected(refs)
}

forms().then(extensions).then(() => console.log('Synthetic form and extension callback lifetimes passed'))
