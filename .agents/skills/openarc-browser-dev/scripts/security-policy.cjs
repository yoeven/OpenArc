// Run from the repository root with Node. No access to the real Keychain or user profile.
const assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path')
const local = require('node:module').createRequire(process.cwd() + '/package.json')
const ts = local('typescript')
const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'openarc-policy-'))
let encrypt = false,
  touch = false,
  opened = [],
  prompts = []
const mocks = {
  electron: {
    app: { getPath: () => root },
    systemPreferences: { canPromptTouchID: () => touch },
    dialog: {
      showMessageBox: (o) => {
        prompts.push(o)
        return Promise.resolve({ response: o.cancelId })
      }
    },
    shell: {
      openPath: (file) => {
        opened.push(file)
        return Promise.resolve('')
      }
    }
  },
  './store': { uid: () => String(Math.random()), store: { state: { settings: { passkeysEnabled: true } } } },
  './secrets': require('./secrets-fixture.cjs')({ isEncryptionAvailable: () => encrypt, encryptString: () => Buffer.from('synthetic-ciphertext'), decryptString: () => '' }),
  './paths': { isDev: false },
  './tabs': { tabs: { tabForWebContents: () => ({}) } }
}
function load(file, extra = '') {
  const code = ts.transpileModule(fs.readFileSync('src/' + file + '.ts', 'utf8') + '\n' + extra, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
  const result = {}
  Function('exports', 'require', code)(result, (n) => mocks[n] ?? (n.startsWith('.') ? {} : local(n)))
  return result
}
async function run() {
  mocks['@shared/autofill'] = load('shared/autofill')
  mocks['@shared/domains'] = load('shared/domains')
  mocks['@shared/internalPages'] = load('shared/internalPages')
  const pass = load('main/passkeys', 'export {sealKey,validRpId}'),
    auto = load('main/autofill', 'export {seal,securePaymentFrame}')
  await assert.rejects(pass.sealKey('synthetic'), /Keychain/)
  await assert.rejects(auto.seal('synthetic'), /Keychain/)
  assert(!await pass.vaultAvailable())
  encrypt = true
  assert(!await pass.vaultAvailable())
  assert((await pass.sealKey('synthetic')).encrypted)
  assert((await auto.seal('synthetic')).encrypted)
  assert(!pass.validRpId('shop.site.github.io', 'github.io'))
  assert(pass.validRpId('shop.site.github.io', 'site.github.io'))
  assert(!pass.validRpId('test.co.uk', 'co.uk'))
  assert(!pass.validRpId('test.company.example', 'evil.example'))
  const frame = { url: 'http://example.org/', parent: null }
  frame.top = frame
  const wc = { mainFrame: frame, isDestroyed: () => false }
  assert(!auto.securePaymentFrame(wc, frame))
  frame.url = 'https://example.org/'
  assert(auto.securePaymentFrame(wc, frame))
  const ui = load('main/uiSecurity')
  for (const kind of ['shell', 'settings']) {
    const controls = { on() {}, setWindowOpenHandler() {}, setAudioMuted(value) { this.muted = value } }
    ui.lockUiView(controls, kind)
    assert.equal(controls.muted, true)
    if (kind === 'shell') {
      controls.isDestroyed = () => false
      controls.mainFrame = { url: 'openarc://ui/?view=shell' }
      const event = { sender: controls, senderFrame: controls.mainFrame }
      assert(ui.isUiRequest(event))
      ui.retireUiView(controls)
      assert(!ui.isUiRequest(event))
      assert(!ui.isUiDocument(controls))
    }
  }
  ui.registerPageView(wc)
  assert(!ui.isUiRequest({ sender: wc, senderFrame: frame }))
  frame.url = 'openarc://history/'
  assert(ui.isUiRequest({ sender: wc, senderFrame: frame }))
  assert(!ui.isUiRequest({ sender: wc, senderFrame: { url: frame.url } }))
  frame.url = 'openarc://history.example/'
  assert(!ui.isUiRequest({ sender: wc, senderFrame: frame }))
  const profile = path.join(root, 'OpenArc'),
    alias = path.join(root, 'alias')
  fs.mkdirSync(profile)
  fs.symlinkSync(profile, alias)
  const debugging = (folder, isPackaged = true) => {
    const switches = new Map([['remote-debugging-port', '1'], ['remote-debugging-pipe', ''], ['remote-debugging-address', '0.0.0.0'], ...(folder === undefined ? [] : [['user-data-dir', folder]])])
    Object.assign(mocks.electron.app, { isPackaged, commandLine: { hasSwitch: (name) => switches.has(name), getSwitchValue: (name) => switches.get(name) ?? '', removeSwitch: (name) => switches.delete(name) } })
    ui.refuseRemoteDebugging()
    return [...switches.keys()].filter((name) => name.startsWith('remote-debugging')).length
  }
  for (const folder of [undefined, profile, profile + '/', path.join(root, 'other', '..', 'OpenArc'), path.join(root, 'openarc'), alias]) assert.equal(debugging(folder), 0, `the signed-in profile opened to a debugger as ${folder}`)
  assert.equal(debugging(path.join(root, 'elsewhere')), 3)
  assert.equal(debugging(profile, false), 3)
  const probes = []
  mocks['./nativeWindows'] = {
    nativeWindows: () => ({
      downloadQuarantine(...args) {
        assert.equal(args.length, 3)
        const [file, install, done] = args
        probes.push([file, install])
        done(false)
        return true
      }
    })
  }
  mocks['./threatList'] = { listedDomain: url => url === 'https://listed.test/', loadThreatList() {} }
  mocks['./threatProtection'] = { googleThreat: async (_session, url) => url === 'https://example.com/danger' }
  const download = load('main/downloadSecurity')
  const request = { current: () => true, url: 'https://username:password@site.test:8443/token?secret=hidden#private', mimeType: 'application/octet-stream' }
  const open = (path, options) => download.openDownload(path, { ...request, ...options })
  const warnings = ['file.command', 'file.PKG', 'file.dmg', 'file.webloc', 'file.url', 'file.zip', 'file.mobileconfig', 'file.command   ', 'file.unknown', 'file', 'file\u202e.txt', 'file\u200b.pdf', 'file.docm']
  for (const name of warnings) {
    const file = path.join(root, name)
    fs.writeFileSync(file, 'test')
    assert.match(await open(file), /cancelled/)
  }
  const text = path.join(root, 'file.txt')
  fs.writeFileSync(text, 'test')
  assert.equal(await open(text), '')
  assert.match(await open(text, { extension: 'test\n\u202eextension' }), /cancelled/)
  assert(!prompts.at(-1).message.includes('\n') && !prompts.at(-1).message.includes('\u202e'))
  assert.match(await open(text, { mimeType: 'application/x-apple-diskimage; charset=utf-8' }), /cancelled/)
  fs.chmodSync(text, 0o700)
  assert.match(await open(text), /cancelled/)
  assert.equal(prompts.length, warnings.length + 3)
  if (process.platform === 'darwin') {
    assert.equal(probes.length, prompts.length)
    assert(probes.every(([file, install]) => path.dirname(file) === root && !install))
  }
  for (const prompt of prompts) {
    assert.equal(prompt.defaultId, 0)
    assert.equal(prompt.cancelId, 0)
    assert.deepEqual(prompt.buttons, ['Cancel', 'Open'])
    assert.match(prompt.detail, /From https:\/\/site\.test:8443\n/)
    if (process.platform === 'darwin') assert.match(prompt.detail, /couldn’t verify the macOS quarantine marker/)
    assert.doesNotMatch(prompt.detail, /username|password|token|secret|hidden|private|\u202e|\u200b/)
  }
  fs.chmodSync(text, 0o600)
  assert.match(await open(text, { url: 'https://listed.test/' }), /cancelled/)
  assert.match(prompts.at(-1).detail, /domain reported for threats/)
  assert.doesNotMatch(prompts.at(-1).detail, /Google/)
  assert.match(await open(text, { session: {}, url: 'https://example.com/danger' }), /cancelled/)
  assert.match(prompts.at(-1).detail, /Advisory provided by Google/)
  assert.doesNotMatch(prompts.at(-1).detail, /example\.com\/danger/)
  const link = path.join(root, 'link.txt')
  fs.symlinkSync(text, link)
  for (const path of [link, root, 'relative.txt']) assert.match(await open(path), /regular file/)
  assert.deepEqual(opened, [text])
  const delayed = path.join(root, 'pending.txt')
  fs.writeFileSync(delayed, 'test')
  mocks['./threatList'].loadThreatList = async () => {
    await fs.promises.chmod(delayed, 0o700)
  }
  assert.match(await open(delayed), /cancelled/)
  assert.equal(opened.length, 1)
  mocks['./threatList'].loadThreatList = () => {}
  const changed = path.join(root, 'file\n.command')
  fs.writeFileSync(changed, 'original')
  mocks.electron.dialog.showMessageBox = async ({ detail }) => {
    assert(!detail.includes('file\n'))
    fs.renameSync(changed, changed + '.old')
    fs.writeFileSync(changed, 'replacement')
    return { response: 1 }
  }
  assert.match(await open(changed), /changed/)
  assert.equal(opened.length, 1)
  let live = true
  mocks.electron.dialog.showMessageBox = async () => {
    assert.match(await open(changed), /cancelled/)
    live = false
    return { response: 1 }
  }
  assert.match(await open(changed, { current: () => live }), /cancelled/)
  assert.equal(opened.length, 1)
  mocks.electron.dialog.showMessageBox = async () => ({ response: 1 })
  assert.equal(await open(changed), '')
  assert.equal(opened.length, 2)
  mocks['./nativeWindows'].nativeWindows = () => null
  assert.equal(await download.downloadQuarantine(text, true), false)
  mocks['./nativeWindows'].nativeWindows = () => ({ downloadQuarantine() { throw Error('Unavailable metadata') } })
  assert.equal(await download.downloadQuarantine(text, true), false)
  console.log('Synthetic vault, domain, payment, UI and download checks passed')
}
run().finally(() => fs.rmSync(root, { recursive: true, force: true }))
