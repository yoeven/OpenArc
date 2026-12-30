// macOS. Downloads, checks and swaps a synthetic signed release with the real hdiutil, ditto and codesign. Nothing leaves the temporary folder.
const assert = require('node:assert/strict')
const { execFile, execFileSync } = require('node:child_process')
const { createHash, generateKeyPairSync } = require('node:crypto')
const { EventEmitter, once } = require('node:events')
const fs = require('node:fs')
const { join } = require('node:path')
const { promisify } = require('node:util')
const ts = require('typescript')
const { signUpdate } = require('../../../../build/sign-update.cjs')
const { version } = require('../../../../package.json')

const code = ts.transpileModule(fs.readFileSync('src/main/selfUpdate.ts', 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const root = fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(), 'oa-self-update-')))
const [apps, temp, data, web] = ['Apps folder', 'temp', 'data', 'web'].map(name => join(root, name))
const bundle = join(apps, 'OpenArc.app')
const home = 'https://github.com/example/browser'
const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
const keys = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return { trusted: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), secret: privateKey.export({ type: 'pkcs8', format: 'pem' }) }
}
const key = keys()
const plist = (path, name) => run('plutil', '-extract', name, 'raw', join(path, 'Contents/Info.plist')).trim()
const make = (path, number, id = 'com.openarc.browser') => {
  fs.mkdirSync(join(path, 'Contents/MacOS'), { recursive: true })
  fs.mkdirSync(join(path, 'Contents/Resources'))
  fs.copyFileSync('/bin/sleep', join(path, 'Contents/MacOS/OpenArc'))
  fs.writeFileSync(join(path, 'Contents/Resources/app.asar'), 'fixture')
  fs.writeFileSync(join(path, 'Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>OpenArc</string><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleShortVersionString</key><string>${number}</string></dict></plist>`)
  run('codesign', '--force', '--sign', '-', path)
}
const names = ['Apple-Silicon', 'Intel'].map(label => `OpenArc-${version}-${label}.dmg`)
const image = async (kind, { id, contains = version, damage } = {}) => {
  const source = join(root, kind)
  make(join(source, 'OpenArc.app'), contains, id)
  if (damage) fs.writeFileSync(join(source, 'OpenArc.app/Contents/Resources/app.asar'), 'changed after signing')
  await promisify(execFile)('hdiutil', ['create', '-quiet', '-fs', 'HFS+', '-srcfolder', source, join(root, kind + '.dmg')])
}
function publish(kind = 'good') {
  fs.rmSync(web, { recursive: true, force: true })
  fs.mkdirSync(web)
  for (const name of names) fs.copyFileSync(join(root, kind + '.dmg'), join(web, name))
  const hash = createHash('sha256').update(fs.readFileSync(join(web, names[0]))).digest('hex')
  fs.writeFileSync(join(web, 'SHA256SUMS.txt'), names.map(name => `${hash}  ${name}\n`).join(''))
  signUpdate(web, key.secret, key.trusted)
}
function launch({ path = bundle, homepage = home } = {}) {
  const app = Object.assign(new EventEmitter(), { getPath: name => ({ temp, userData: data })[name], runningUnderARM64Translation: false })
  const api = {}
  const spawned = []
  const load = name => {
    if (name === 'electron') return { app }
    if (name === '@shared/help') return { HOMEPAGE: homepage }
    if (name === '@shared/updateKey.json') return { __esModule: true, default: { ed25519: key.trusted } }
    if (name === 'node:child_process') return { ...require(name), spawn: (...args) => { spawned.push(args); return { unref() {} } } }
    return require(name)
  }
  Function('exports', 'require', 'process', 'console', code)(api, load, { platform: 'darwin', arch: process.arch, pid: 1, execPath: join(path, 'Contents/MacOS/OpenArc') }, { warn() {} })
  return { ...api, app, spawned }
}
const get = async url => {
  assert.ok(url.startsWith(`${home}/releases/download/v${version}/`), url)
  const file = join(web, url.split('/').at(-1))
  return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response('Not Found', { status: 404 })
}
const never = new AbortController().signal
const untouched = message => {
  assert.equal(plist(bundle, 'CFBundleShortVersionString'), '0.0.1', message)
  assert.deepEqual(fs.readdirSync(apps), ['OpenArc.app'], message)
  assert.deepEqual(fs.readdirSync(temp), [], message)
  assert.ok(!run('mount').includes(root), message)
}

async function main() {
  for (const dir of [apps, temp, data]) fs.mkdirSync(dir)
  make(bundle, '0.0.1')
  await Promise.all([image('good'), image('older', { contains: '0.0.0' }), image('other', { id: 'com.example.other' }), image('damaged', { damage: true })])
  assert.equal(launch().replaceable(), true)
  assert.equal(launch({ homepage: '' }).replaceable(), false)
  assert.equal(launch({ path: '/private/var/folders/x/AppTranslocation/y/d/OpenArc.app' }).replaceable(), false)
  assert.equal(launch({ path: '/System/Applications/Calculator.app' }).replaceable(), false)

  publish()
  assert.throws(() => signUpdate(web, keys().secret, key.trusted), /does not match/)
  assert.throws(() => signUpdate(web, ''), /Set OPENARC_UPDATE_KEY/)
  assert.throws(() => signUpdate(web, 'nonsense'), error => /not a readable/.test(error.message) && !error.message.includes('nonsense'))
  const edit = (name, change) => fs.writeFileSync(join(web, name), change(fs.readFileSync(join(web, name))))
  for (const [reason, prepare] of [
    [/isn’t signed by OpenArc/, () => { publish(); edit('SHA256SUMS.txt', data => data.toString().replaceAll(/^[0-9a-f]{4}/gm, '0000')) }],
    [/isn’t signed by OpenArc/, () => { publish(); const other = keys(); signUpdate(web, other.secret, other.trusted) }],
    [/isn’t signed by OpenArc/, () => { publish(); fs.writeFileSync(join(web, 'SHA256SUMS.txt.sig'), '') }],
    [/no complete download/, () => { publish(); fs.rmSync(join(web, 'SHA256SUMS.txt.sig')) }],
    [/doesn’t match its checksum/, () => { publish(); for (const name of names) edit(name, data => Buffer.concat([data, Buffer.from('x')])) }],
    [/not the expected version/, () => publish('older')],
    [/not the expected version/, () => publish('other')],
    [/codesign/, () => publish('damaged')]
  ]) {
    prepare()
    const h = launch()
    await assert.rejects(h.stageUpdate(version, get, never), reason)
    h.installStagedUpdate()
    assert.equal(h.app.listenerCount('quit'), 0)
    untouched(String(reason))
  }

  publish()
  {
    const h = launch()
    const stop = new AbortController()
    const held = async (url, signal) => url.endsWith('.dmg') ? new Response(new ReadableStream({ start(stream) { stream.enqueue(new Uint8Array(9)); signal.addEventListener('abort', () => stream.error(signal.reason)); setTimeout(() => stop.abort(Error('Turned off')), 50) } })) : get(url)
    await assert.rejects(h.stageUpdate(version, held, stop.signal), /Turned off/)
    h.installStagedUpdate()
    untouched('stopped')
  }
  fs.mkdirSync(join(apps, '.OpenArc-update.app/Contents/Resources/app.asar'), { recursive: true })
  const h = launch()
  await h.stageUpdate(version, get, never)
  assert.equal(plist(bundle, 'CFBundleShortVersionString'), '0.0.1', 'Nothing changes before quitting')
  assert.deepEqual(fs.readdirSync(temp), [])
  h.installStagedUpdate()
  h.installStagedUpdate()
  assert.equal(plist(bundle, 'CFBundleShortVersionString'), version)
  run('codesign', '--verify', '--deep', '--strict', bundle)
  assert.equal(h.spawned.length, 1)
  assert.equal(h.takeFailedUpdate(), undefined)
  const [shell, args] = h.spawned[0]
  const old = require('node:child_process').spawn('/bin/sleep', ['0.5'])
  args[3] = String(old.pid)
  const cleanup = require('node:child_process').spawn(shell, args)
  await once(cleanup, 'exit')
  assert.deepEqual(fs.readdirSync(apps), ['OpenArc.app'], 'The old copy goes after the process ends')

  run('rm', '-rf', bundle)
  make(bundle, '0.0.1')
  const blocked = launch()
  await blocked.stageUpdate(version, get, never)
  run('rm', '-rf', join(apps, '.OpenArc-update.app'))
  blocked.installStagedUpdate()
  assert.equal(plist(bundle, 'CFBundleShortVersionString'), '0.0.1', 'A failed swap puts the old copy back')
  assert.equal(blocked.takeFailedUpdate(), version)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(blocked.takeFailedUpdate(), undefined)
  untouched('failed swap')
  const workflow = fs.readFileSync(join(__dirname, '../../../../.github/workflows/release.yml'), 'utf8')
  assert.match(workflow, /^on:\n  release:\n    types: \[published\]\n\n/m, 'only a GitHub release publishes')
  for (const name of ['ci', 'dmg', 'release']) assert.doesNotMatch(fs.readFileSync(join(__dirname, `../../../../.github/workflows/${name}.yml`), 'utf8'), /^  push:/m, name + ' never runs on a push')
  console.log('Checked signatures, checksums, version, cancellation, replacement, cleanup and rollback')
}

main().finally(() => fs.rmSync(root, { recursive: true, force: true }))
