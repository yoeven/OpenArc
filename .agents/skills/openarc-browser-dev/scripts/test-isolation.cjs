// Static guard on disposable browser launchers, plus live path rejection checks. Never start an app here.
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const { createServer } = require('node:net')
const { join, resolve } = require('node:path')
const { pathToFileURL } = require('node:url')
const { tmpdir } = require('node:os')
const { checkData } = require('../../../../build/privacy.cjs')
const dir = fs.mkdtempSync(join(tmpdir(), 'oa-profile-check-'))

const chromeLauncher = name => name === 'chrome-receiver.mjs' || name.startsWith('ext-conformance/')

function verifyLauncher(name, script) {
  // A separate profile does not isolate the user's Keychain if a subprocess also overrides HOME.
  assert.doesNotMatch(script, /(?:\bHOME|['"]HOME['"]\]?)\s*(?::|=(?!=))|--env\s+HOME\b/, name)
  if (!chromeLauncher(name)) return
  const launches = [...script.matchAll(/\bspawn\(\s*binary\s*,\s*\[([^\]]*)\]|\bexec "\$binary" ([^\n]+)/g)]
  assert.ok(launches.length, name)
  for (const [, args, command] of launches) {
    const invocation = args ?? command
    for (const flag of ['--headless=new', '--use-mock-keychain', '--password-store=basic', '--user-data-dir=']) {
      assert.ok(invocation.includes(flag), name + ' missing ' + flag)
    }
    if (name === 'chrome-receiver.mjs') {
      for (const flag of ['--oa-isolated-test', '--remote-debugging-pipe']) assert.ok(invocation.includes(flag), name + ' missing ' + flag)
      assert.doesNotMatch(invocation, /--remote-debugging-port|--enable-unsafe-extension-debugging/)
      // Bundling can remove the filename and the CLI options but leave the launch itself.
      assert.throws(() => checkData(Buffer.from(invocation), 'out/main/index.js'), /test launcher/)
    }
  }
}

// Run the real process and listener checks with synthetic ps/lsof output. No browser or CDP connection.
async function verifyDiscovery(helper) {
  const ts = require('typescript')
  const source = fs.readFileSync(helper, 'utf8').replace('import.meta.main', 'false')
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const env = { OA_PROFILE: '/tmp/oa-synthetic-discovery' }
  let pid = 1024
  let listener = pid
  let now = 0
  let reads = 0
  let inputs = 0
  let next
  const warnings = []
  const port = '41020'
  const required = '--oa-isolated-test --use-mock-keychain'
  const visible = '--oa-visible-test=' + port
  let flags = required
  const target = { url: 'openarc://ui/?view=overlay', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/test' }
  const deps = {
    'node:child_process': { execFileSync: binary => {
      if (binary === '/bin/ps') return pid + ' /tmp/OpenArc.app/Contents/MacOS/OpenArc ' + flags + ' --user-data-dir=' + env.OA_PROFILE + ' --remote-debugging-port=' + port
      assert.equal(binary, '/usr/sbin/lsof')
      if (!listener) throw Object.assign(Error('No matches'), { status: 1, stdout: '', stderr: '' })
      return String(listener)
    } },
    'node:timers/promises': { setTimeout: async ms => { now += ms } },
    'node:fs': { lstatSync: () => undefined, realpathSync: path => path }
  }
  const api = {}
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  await new AsyncFunction('exports', 'require', 'process', 'fetch', 'WebSocket', 'performance', 'AbortSignal', 'console', js)(
    api, key => deps[key] ?? require(key), { env, platform: 'synthetic' },
    async (url, { redirect, signal }) => {
      assert.equal(url, 'http://127.0.0.1:' + port + '/json/list')
      assert.equal(redirect, 'error')
      reads++
      return { ok: true, json: async () => next(signal) }
    },
    class { send() { inputs++; throw new DOMException('Input timed out', 'TimeoutError') } },
    { now: () => now }, { timeout: ms => ({ ms }) }, { warn: message => warnings.push(message) }
  )
  for (const flag of required.split(' ')) {
    flags = visible + ' ' + flag
    await assert.rejects(api.inspectTest(port), /Expected an isolated/)
    assert.equal(api.testProcess({ cdp: port, visible: true }), undefined)
  }
  assert.equal(reads, 0, 'Do not contact a visible target missing either isolation flag')
  flags = visible + ' ' + required
  assert.deepEqual(api.assertTestDebugger(port), { pid, profile: env.OA_PROFILE, visible: true })
  flags = required
  const timeout = signal => {
    now += signal.ms
    signal.aborted = true
    throw new DOMException('Discovery timed out', 'TimeoutError')
  }
  next = signal => reads === 1 ? [] : reads === 2 ? timeout(signal) : [target]
  const instance = await api.waitForTestWindow(port)
  assert.equal(instance.pid, pid)
  assert.equal(reads, 3)
  assert.match(warnings[0], /json\/list.*5000 ms.*1024/)
  next = signal => reads === 4 ? timeout(signal) : [target]
  const { targets, connect } = await instance.inspect()
  assert.throws(() => connect(targets[0]).send('Input.dispatchKeyEvent'), /Input timed out/)
  assert.equal(reads, 5)
  assert.equal(inputs, 1)
  next = signal => { listener++; return timeout(signal) }
  await assert.rejects(instance.inspect(), /different process/)
  assert.equal(reads, 6, 'No request to the new listener')
  listener = pid
  next = signal => { listener = ++pid; return timeout(signal) }
  await assert.rejects(api.inspectTest(port), /replaced/)
  assert.equal(reads, 7, 'A replacement using the same profile cannot inherit an interrupted lookup')
  await assert.rejects(instance.inspect(), /replaced/)
  assert.equal(reads, 7)
  env.OA_TEST_BROWSER_PID = String(pid - 1)
  await assert.rejects(api.inspectTest(port), /replaced/)
  assert.equal(reads, 7)
  delete env.OA_TEST_BROWSER_PID
  next = () => { throw Error('Bad target list') }
  await assert.rejects(api.inspectTest(port), /Bad target list/)
  assert.equal(reads, 8, 'Other discovery failures are not retryable')
  next = timeout
  await assert.rejects(api.inspectTest(port), /Discovery timed out/)
  assert.equal(reads, 10, 'A normal command gets at most one retry')
  listener++
  await assert.rejects(api.waitForTestWindow(port), /different process/)
  assert.equal(reads, 10)
  listener = pid
  next = () => { throw new DOMException('Unrelated abort', 'AbortError') }
  await assert.rejects(api.waitForTestWindow(port), /Unrelated abort/)
  next = signal => { listener = 0; return timeout(signal) }
  await assert.rejects(api.waitForTestWindow(port), /No debugger listening/)
  listener = pid
  next = timeout
  const start = now
  await assert.rejects(api.waitForTestWindow(port), /Timed out opening/)
  assert.ok(now - start <= 60000, 'Retries remain inside the launch budget')
  assert.equal(inputs, 1)
}

async function verifyHostLookup() {
  const ts = require('typescript')
  const profile = join(dir, 'native-profile')
  const hosts = join(profile, 'NativeMessagingHosts')
  fs.mkdirSync(hosts, { recursive: true })
  const source = fs.readFileSync('src/main/extapi/runtime.ts', 'utf8') + '\nexport { findHost }'
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const switches = new Set(['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'])
  const outside = []
  const inside = fn => (file, ...args) => {
    if (file !== hosts && !file.startsWith(hosts + '/')) {
      outside.push(file)
      throw Error('Unexpected native host directory')
    }
    return fn(file, ...args)
  }
  const deps = {
    electron: { app: { on() {}, getPath: () => profile, commandLine: { hasSwitch: key => switches.has(key) } } },
    'node:path': require('node:path'),
    'node:os': { homedir: () => join(dir, 'account') },
    'node:fs': { promises: { lstat: inside(fs.promises.lstat), readFile: inside(fs.promises.readFile) } }
  }
  const runtime = {}
  new Function('exports', 'require', js)(runtime, id => deps[id] ?? {})
  assert.equal(await runtime.findHost('com.openarc.does_not_exist'), null)
  const name = 'com.openarc.synthetic'
  const file = join(hosts, name + '.json')
  const binary = join(hosts, 'host')
  const manifest = JSON.stringify({ name, type: 'stdio', path: 'host' })
  fs.writeFileSync(file, manifest)
  fs.writeFileSync(binary, '')
  assert.equal((await runtime.findHost(name)).file, file)
  fs.unlinkSync(binary)
  fs.symlinkSync(join(dir, 'outside-host'), binary)
  fs.writeFileSync(join(dir, 'outside-host'), '')
  assert.equal(await runtime.findHost(name), null)
  fs.writeFileSync(file, JSON.stringify({ name, type: 'stdio', path: join(dir, 'outside-host') }))
  assert.equal(await runtime.findHost(name), null)
  fs.writeFileSync(file, manifest)
  fs.unlinkSync(binary)
  fs.writeFileSync(binary, '')
  fs.renameSync(file, join(dir, 'outside.json'))
  fs.symlinkSync(join(dir, 'outside.json'), file)
  assert.equal(await runtime.findHost(name), null)
  assert.deepEqual(outside, [])
}

function verifyProfileFiles(assertTestProfile) {
  const profile = join(dir, 'disposable')
  const outside = join(dir, 'synthetic.json')
  fs.writeFileSync(outside, '{}')
  fs.mkdirSync(join(profile, 'Profiles', 'second'), { recursive: true })
  const history = ['history.sqlite', 'history.sqlite-wal', 'history.sqlite-shm', 'history.sqlite-journal']
  for (const name of [
    'autofill.json', 'autofill.json.tmp', 'passkeys.json', 'passkeys.json.tmp',
    'state.json', 'state.json.tmp', 'state.json.sync.tmp', 'state.json.bak', 'state.json.bak.tmp',
    ...history, ...history.map(file => join('Profiles', 'second', file))
  ]) {
    const file = join(profile, name)
    for (const link of [fs.symlinkSync, fs.linkSync]) {
      link(outside, file)
      assert.throws(() => assertTestProfile(profile), /Unsafe entry/, name)
      fs.unlinkSync(file)
    }
    fs.writeFileSync(file, '{}')
  }
  assertTestProfile(profile)
  fs.symlinkSync(join(dir, 'other'), join(profile, 'Profiles', 'linked'))
  assert.throws(() => assertTestProfile(profile), /Unsafe entry/)
}

async function verify() {
  const helper = join(__dirname, 'test-profile.mjs')
  const { assertTestProfile, assertTestLaunch, assertFreePorts, assertPortOwner, assertTestDebugger, testSocketUrl } = await import(pathToFileURL(helper))
  await verifyHostLookup()
  await verifyDiscovery(helper)
  assertTestProfile(join(dir, 'new', 'profile'))
  for (const path of ['/', '/tmp', tmpdir(), '/Applications', process.cwd(), '..', dir + '/../elsewhere']) assert.throws(() => assertTestProfile(path), path)
  const checkout = join(dir, 'checkout')
  fs.mkdirSync(checkout)
  fs.writeFileSync(join(checkout, 'package.json'), '{}')
  assert.throws(() => assertTestProfile(checkout), /project directory/)
  fs.unlinkSync(join(checkout, 'package.json'))
  const fromTemp = spawnSync(process.execPath, [helper, checkout], { cwd: checkout, encoding: 'utf8' })
  assert.notEqual(fromTemp.status, 0)
  assert.match(fromTemp.stderr, /project directory/)
  fs.symlinkSync(process.cwd(), join(dir, 'link'))
  assert.throws(() => assertTestProfile(join(dir, 'link', 'profile')))
  fs.mkdirSync(join(dir, 'other'))
  verifyProfileFiles(assertTestProfile)
  fs.symlinkSync(join(dir, 'other'), join(dir, 'alias'))
  assert.throws(() => assertTestProfile(join(dir, 'alias', 'profile')))
  fs.mkdirSync(join(dir, 'nested'))
  fs.symlinkSync(join(dir, 'other'), join(dir, 'nested', 'home'))
  assert.throws(() => assertTestProfile(join(dir, 'nested')))
  fs.mkdirSync(join(dir, 'redirect'))
  fs.symlinkSync(join(dir, 'other'), join(dir, 'redirect', 'NativeMessagingHosts'))
  assert.throws(() => assertTestProfile(join(dir, 'redirect')))
  const env = { ...process.env, TMPDIR: '/' }
  const rejected = spawnSync(process.execPath, [join(__dirname, 'test-profile.mjs'), process.cwd()], { env })
  assert.notEqual(rejected.status, 0)
  await assert.rejects(assertFreePorts('9999', 9999))
  for (const p of [undefined, 0, 1024, '5555extra', 70000]) await assert.rejects(assertFreePorts(p))
  const listener = createServer()
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok))
  const { port } = listener.address()
  try {
    await assert.rejects(assertFreePorts(port), { code: 'EADDRINUSE' })
    if (process.platform === 'darwin') {
      assertPortOwner(process.pid, port)
      assert.throws(() => assertPortOwner(process.pid + 1, port))
      assert.throws(() => assertTestDebugger(port, true))
      assert.throws(() => assertTestDebugger(port))
    }
  } finally {
    await new Promise(ok => listener.close(ok))
  }
  await assertFreePorts(port)
  if (process.platform === 'darwin') {
    const bundle = join(dir, 'OpenArc.app')
    const info = join(bundle, 'Contents', 'Info.plist')
    const binary = join(bundle, 'Contents', 'MacOS', 'OpenArc')
    fs.mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
    const plist = (id, exe) => fs.writeFileSync(info, `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>${exe}</string></dict></plist>`)
    plist('test.unrelated', 'OpenArc')
    assert.throws(() => assertTestLaunch(bundle), /bundle identity/)
    plist('com.openarc.browser', 'Other')
    assert.throws(() => assertTestLaunch(bundle), /bundle identity/)
    plist('com.openarc.browser', 'OpenArc')
    fs.symlinkSync(join(dir, 'outside-host'), binary)
    assert.throws(() => assertTestLaunch(bundle), /executable/)
    fs.unlinkSync(binary)
    fs.writeFileSync(binary, '', { mode: 0o700 })
    const args = [helper, join(dir, 'packaged'), bundle, String(port)]
    assert.equal(execFileSync(process.execPath, args, { encoding: 'utf8' }).trim(), fs.realpathSync(bundle))
    const wrongHome = spawnSync(process.execPath, args, { env: { ...process.env, HOME: dir }, encoding: 'utf8' })
    assert.notEqual(wrongHome.status, 0)
    assert.match(wrongHome.stderr, /unmodified HOME/)
  }
  execFileSync(process.execPath, [join(__dirname, 'ext-conformance', 'fixture-check.mjs')])
  let count = 0
  const chrome = 'ext-conformance/fixture.mjs'
  const safe = "spawn(binary, ['--headless=new', '--use-mock-keychain', '--password-store=basic', '--user-data-dir=dir'])"
  verifyLauncher(chrome, safe)
  assert.throws(() => verifyLauncher(chrome, safe + '\nspawn(binary, [])'), /missing/)
  for (const overwrite of ["process.env['HOME'] = dir", 'env: { ...process.env, HOME: dir }', "env: { 'HOME': dir }", '--env HOME=/tmp/test']) {
    assert.throws(() => verifyLauncher(chrome, safe + '\n' + overwrite))
  }
  const expected = new Set(['bg-instance.mjs', 'perf-launch.mjs', 'packaged-history.mjs', 'reopen-search.mjs', 'restored-sidebar.mjs', 'protected-playback.mjs', 'packaged-media.mjs', 'packaged-sites.mjs', 'packaged-relay.mjs',
    'chrome-receiver.mjs', 'ext-conformance/chrome-truth.sh', 'ext-conformance/active.mjs', 'ext-conformance/control.mjs'])
  for (const name of fs.readdirSync(__dirname, { recursive: true })) {
    if (!/\.(sh|cjs|mjs)$/.test(name) || name === 'test-isolation.cjs' || name === 'test-profile.mjs') continue
    const script = fs.readFileSync(join(__dirname, name), 'utf8')
    if (!expected.delete(name) && !/--headless=new|execFileSync\('open'|spawn\(binary,|\bopen -[^\n]*-a /.test(script)) continue
    assert.match(script, /--user-data-dir=/, name)
    verifyLauncher(name, script)
    assert.ok(script.includes('--use-mock-keychain'), name + ' needs a mock Keychain')
    if (chromeLauncher(name)) {
      assert.match(script, /--headless=new/, name)
      assert.match(script, /--password-store=basic/, name)
      assert.match(script, /chromeBinary\(|chrome-binary /, name)
      if (name === 'chrome-receiver.mjs') {
        assert.match(script, /assertChromeHome\(process\.env\.HOME, userInfo\(\)\.homedir\)/)
        assert.match(script, /assertTestProfile\(profile\)\s+const child = spawn\(binary,/)
        assert.match(script, /await executable\(options\)[\s\S]+chrome\(binary, chromeProfile\(join\(root, 'profile'\)\)\)/)
        assert.match(script, /\/usr\/bin\/codesign[\s\S]+\/usr\/sbin\/spctl[\s\S]+return binary/)
        assert.match(script, /identifier "com\.google\.Chrome" and anchor apple generic and certificate leaf\[subject\.OU\] = "EQHXZ8M8AV"/)
      }
    } else {
      const check = script.indexOf('assertTestLaunch(')
      const launch = script.search(/execFileSync\('open'|spawn\(bin,/)
      assert.ok(check >= 0 && check < launch, name + ' must validate HOME and target before launch')
      assert.match(script, /--oa-isolated-test/, name)
    }
    assert.doesNotMatch(script, /pkill\s+-f/, name)
    count++
  }
  assert.deepEqual([...expected], [])
  for (const flags of [[], ['--public-sample', 'https://example.org/'], ['--public-sign-in', 'https://example.org/'], ['--public-documents', 'https://example.org/'], ['--local-video', '--public-documents'], ['--local-setup', '--public-sign-in'], ['--local-setup', '--public-sample'], ['--visible-setup', '--public-sample'], ['--local-devices']]) {
    const check = spawnSync(process.execPath, [join(__dirname, 'packaged-sites.mjs'), '/no/such.app', ...flags], { encoding: 'utf8' })
    assert.notEqual(check.status, 0)
    assert.match(check.stderr, /Usage: node packaged-sites/)
  }
  for (const flags of [[], ['--devices'], ['--local-screen', '--local-devices'], ['--local-pair', '--local-devices']]) {
    const check = spawnSync(process.execPath, [join(__dirname, 'packaged-media.mjs'), '/no/such.app', ...flags], { encoding: 'utf8' })
    assert.notEqual(check.status, 0)
    assert.match(check.stderr, /Usage: node packaged-media/)
  }
  const runner = fs.readFileSync(join(__dirname, 'bg-instance.mjs'), 'utf8')
  for (const mock of ['requestDefaultBrowser:', 'requestScreenAccess:', 'desktopCapturer.getSources =', 'systemPreferences.askForMediaAccess =', 'electron.shell.openExternal =', 'safeStorage.isEncryptionAvailable =']) {
    assert.ok(runner.includes(mock), 'Missing isolation for ' + mock)
  }
  const ownerCheck = runner.indexOf('assertPortOwner(pid, expected)')
  assert.ok(ownerCheck >= 0 && ownerCheck < runner.indexOf('fetch('))
  assert.match(runner, /Unexpected debugger endpoint/)
  const visible = fs.readFileSync(join(__dirname, 'test-instance.sh'), 'utf8')
  assert.match(visible, /bg-instance\.mjs" start-visible/)
  assert.match(visible, /bg-instance\.mjs" stop-visible/)
  assert.doesNotMatch(visible, /Electron\.app|--user-data-dir|\/tmp\/oa-test/)
  assert.notEqual(spawnSync('bash', [join(__dirname, 'test-instance.sh'), 'start', String(port), process.cwd()]).status, 0)
  assert.notEqual(spawnSync('bash', [join(__dirname, 'test-instance.sh'), 'stop']).status, 0)
  for (const name of [...fs.readdirSync(__dirname).filter(name => /^cdp-.*\.mjs$/.test(name)), 'main-eval.mjs']) {
    const script = fs.readFileSync(join(__dirname, name), 'utf8')
    assert.match(script, /await inspectTest\(port/, name)
    assert.doesNotMatch(script, /fetch\(|new WebSocket\(/, name)
  }
  const socket = 'ws://127.0.0.1:54321/devtools/page/test'
  assert.equal(testSocketUrl(socket, 54321), socket)
  for (const bad of [socket.replace('54321', '54322'), socket.replace('127.0.0.1', 'outside.example'), socket.replace('//', '//user@'), socket.replace('ws:', 'http:')]) {
    assert.throws(() => testSocketUrl(bad, 54321), /Unexpected debugger/)
  }
  for (const name of ['index.ts', 'profiles.ts']) {
    const source = fs.readFileSync(resolve('src/main', name), 'utf8')
    assert.doesNotMatch(source.replaceAll("app.commandLine.hasSwitch('use-mock-keychain')", ''), /use-mock-keychain|password-store=basic/)
  }
  console.log(count + ' disposable launchers use mock Keychain flags')
}

verify().finally(() => fs.rmSync(dir, { recursive: true, force: true }))
