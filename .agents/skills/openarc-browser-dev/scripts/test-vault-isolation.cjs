// Run the real guards with inert native APIs and no filesystem access beyond the three source files.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const ts = require('typescript')

function compile(name, extra = '') {
  const source = readFileSync(path.resolve(__dirname, '../../../../src/main', name + '.ts'), 'utf8') + '\n' + extra
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const run = new Function('exports', 'require', 'process', js)
  return deps => {
    const exports = {}
    run(exports, id => deps[id] ?? {}, { platform: 'darwin' })
    return exports
  }
}

const isolation = compile('vaultIsolation')
const passkeys = compile('passkeys', 'export { sealKey, unsealKey, saveVault }')
const autofill = compile('autofill', `
  export { seal, unseal, saveVault, currentField, pick }
  export function seed(card, field) {
    cache = { addresses: [], cards: [card] }
    open = field
  }
`)

async function check(isPackaged, flags, isolated) {
  const calls = []
  const record = name => {
    calls.push(name)
    return true
  }
  const forbidden = name => () => {
    calls.push(name)
    assert.fail('Unexpected vault access: ' + name)
  }
  const settings = { passkeysEnabled: true, autofillCards: true, autofillCardAuth: true }
  const frame = { isDestroyed: () => false, url: 'https://example.test/', send(channel) { if (channel === 'autofill-fill') calls.push(channel) } }
  frame.top = frame
  const wc = { id: 1, mainFrame: frame, isDestroyed: () => false, getURL: () => frame.url }
  const view = { webContents: wc, getVisible: () => true, off() {} }
  const tab = { id: 'tab', profileId: 'fixture' }
  const win = { canPromptFor: () => true, focusedTabId: () => tab.id, overlayKind() {}, showAutofill() {} }
  const deps = {
    electron: {
      app: { isPackaged, commandLine: { hasSwitch: flag => flags.includes(flag) }, getPath: () => '/fixture' },
      safeStorage: { isEncryptionAvailable: () => record('available'), encryptString: forbidden('encrypt'), decryptString: forbidden('decrypt') },
      systemPreferences: {
        canPromptTouchID: () => record('biometric'),
        promptTouchID: async () => {
          record('prompt')
          throw Error('Synthetic cancellation')
        }
      }
    },
    'node:path': path,
    'node:fs': { mkdirSync() {}, writeFileSync: forbidden('write'), readFileSync: forbidden('read'), renameSync: forbidden('rename') },
    './store': { store: { state: { settings } } },
    './browserSettings': { sessionOverrides: () => ({}) },
    './tabs': { tabs: { view: () => view, get: () => tab, tabForWebContents: () => tab } },
    './windows': { windows: { forTab: () => win } }
  }
  if (isolated) {
    for (const name of ['safeStorage', 'systemPreferences']) {
      deps.electron[name] = new Proxy({}, { get: (_, method) => forbidden(name + '.' + String(method)) })
    }
  }
  deps['./vaultIsolation'] = isolation(deps)
  assert.equal(deps['./vaultIsolation'].isolatedTestVault, isolated)
  const pass = passkeys(deps)
  const auto = autofill(deps)
  assert.equal(pass.vaultAvailable(), !isolated)
  const card = { id: 'item', profileId: tab.profileId, encrypted: true, number: '' }
  const field = { win, view, tabId: tab.id, profileId: tab.profileId, wcId: wc.id, frame, frameUrl: frame.url, pageUrl: frame.url, kind: 'card', items: [{ kind: 'card', id: card.id }] }
  auto.seed(card, field)
  assert.equal(auto.currentField(field), true)
  await auto.pick(0)
  if (!isolated) {
    assert.deepEqual(calls, ['biometric', 'available', 'biometric', 'prompt'])
    return
  }
  for (const handle of [pass.handlePasskeyGet, pass.handlePasskeyCreate]) {
    const result = await handle(wc, frame, {})
    assert.equal(result.ok, false)
    assert.equal(result.name, 'NotAllowedError')
  }
  assert.throws(() => pass.sealKey(''), /Keychain unavailable/)
  assert.throws(() => pass.unsealKey({ encrypted: true, privateKey: '' }), /Keychain unavailable/)
  assert.throws(() => pass.saveVault([{ encrypted: false, privateKey: '' }]), /Keychain unavailable/)
  assert.throws(() => auto.seal(''), /Keychain access is required/)
  assert.equal(auto.unseal(card), '')
  settings.autofillCardAuth = false
  auto.seed(card, field)
  await auto.pick(0)
  const legacy = { ...card, encrypted: false }
  auto.seed(legacy, null)
  assert.equal(auto.unseal(legacy), '')
  assert.throws(() => auto.saveVault(), /Keychain access is required/)
  // Autofill intentionally catches failures. Count attempted calls even when a denial was swallowed.
  assert.deepEqual(calls, [])
}

async function verify() {
  const flags = ['oa-isolated-test', 'user-data-dir', 'use-mock-keychain']
  for (const packaged of [false, true]) {
    for (let mask = 0; mask < 8; mask++) await check(packaged, flags.filter((_, i) => mask & (1 << i)), mask === 7)
  }
  console.log('Synthetic development and packaged vault isolation checks passed')
}

verify().catch(error => {
  console.error(error)
  process.exitCode = 1
})
