// Exercise macOS update handoff with fake timers, metadata, downloads, prompts and Squirrel.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const { GitHubProvider } = require('electron-updater/out/providers/GitHubProvider')

const source = readFileSync('src/main/updater.ts', 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
const tick = () => new Promise(resolve => setImmediate(resolve))

function launch(flags = [], homepage = '') {
  const files = ['-mac.zip', '.dmg', '-arm64-mac.zip', '-arm64.dmg'].map(suffix => ({
    url: 'OpenArc-2.0.0' + suffix, size: 123, sha512: Buffer.alloc(64, 9).toString('base64')
  }))
  const app = Object.assign(new EventEmitter(), { getVersion: () => '1.0.0', commandLine: { hasSwitch: flag => flags.includes(flag) } })
  const state = { hasUpdateFeed: true, updateReady: null, updateCheckedAt: 0, settings: { autoUpdate: true } }
  const observers = new Set()
  const store = {
    state,
    update(fn) {
      fn(state)
      for (const observer of observers) observer()
    },
    onChange(fn) {
      observers.add(fn)
      return () => observers.delete(fn)
    }
  }
  const client = new EventEmitter()
  const native = new EventEmitter()
  const timers = new Set()
  const h = {
    app, state, client, native, timers, imports: 0, checks: 0, downloads: 0, installs: 0, cancellations: 0,
    relaunches: [], toasts: [], staged: [], failed: undefined, stage: async version => { h.staged.push(version) },
    requests: [], opened: [], deadlines: [], prompts: [], reply: { response: 1 }, feed: 'http://127.0.0.1:5555',
    result: { isUpdateAvailable: true, updateInfo: { tag: 'v2.0.0', version: '2.0.0', files }, cancellationToken: { cancel: () => h.cancellations++ } },
    enable() {
      state.settings.autoUpdate = true
      for (const observer of observers) observer()
    },
    disable() {
      state.settings.autoUpdate = false
      for (const observer of observers) observer()
    },
    handoff: () => client.emit('update-downloaded', h.result.updateInfo),
    ready: (origin = h.feed) => native.emit('update-downloaded', {}, '', '', new Date(), origin + '/package.zip'),
    fire(delay) {
      const timer = [...timers].find(entry => entry.delay === delay)
      assert(timer, 'Expected timer for ' + delay)
      if (!timer.repeat) timers.delete(timer)
      timer.fn()
    },
    clean() {
      assert.equal(timers.size, 0)
      assert.equal(observers.size, 0)
      assert.equal(app.listenerCount('will-quit'), 1)
      for (const event of ['update-downloaded', 'update-not-available', 'download-progress']) {
        assert.equal(native.listenerCount(event), 0)
        assert.equal(client.listenerCount(event), 0)
      }
      assert.equal(native.listenerCount('error'), 1)
    }
  }
  const schedule = (fn, delay, repeat = false) => {
    const timer = { fn, delay, repeat, refreshed: 0, refresh() { timer.refreshed++ } }
    timers.add(timer)
    return timer
  }
  const cancel = timer => timers.delete(timer)
  const dialog = {
    async showMessageBox(opts) {
      h.prompts.push(opts)
      return h.reply
    }
  }
  native.getFeedURL = () => h.feed
  native.on('error', error => client.emit('error', error))
  client.checkForUpdates = async () => {
    h.checks++
    assert.equal(client.autoDownload, false)
    assert.equal(client.autoInstallOnAppQuit, true)
    assert.equal(client.allowPrerelease, false)
    assert.equal(client.allowDowngrade, false)
    return h.metadata ?? h.result
  }
  client.downloadUpdate = async token => {
    h.downloads++
    assert.equal(token, h.result.cancellationToken)
    assert.equal(client.listenerCount('download-progress'), 1)
    return h.transfer ?? []
  }
  client.quitAndInstall = () => h.installs++
  const load = name => {
    if (name === 'electron') return { app, dialog, autoUpdater: native, shell: { openExternal: async url => h.opened.push(url) } }
    if (name === '@shared/help') return { HOMEPAGE: homepage }
    if (name === './profiles') return { profileSession: id => id }
    if (name === './threatProtection') return { transport: async profile => (assert.equal(profile, 'default'), { fetch: async (url, options) => (h.requests.push({ url, ...options }), h.releases()) }) }
    if (name === './store') return { store }
    if (name === './browserSettings') return { relaunch: asked => h.relaunches.push(asked) }
    if (name === './windows') return { windows: { focused: () => ({ toast: text => h.toasts.push(text) }) } }
    if (name === './selfUpdate') return { takeFailedUpdate: () => { const version = h.failed; h.failed = undefined; return version }, stageUpdate: (...args) => h.stage(...args) }
    if (name === 'electron-updater') {
      h.imports++
      return { default: { autoUpdater: client } }
    }
    throw Error('Unexpected module ' + name)
  }
  const api = {}
  Function('exports', 'require', 'process', 'console', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'AbortSignal', code)(
    api, load, { platform: 'darwin' }, { warn() {} }, schedule, cancel, (fn, delay) => schedule(fn, delay, true), cancel,
    { timeout: delay => { const deadline = new AbortController(); h.deadlines.push({ delay, abort: () => deadline.abort() }); return deadline.signal } }
  )
  return Object.assign(h, api)
}

async function main() {
  {
    const h = launch()
    const base = '/example/browser/releases'
    const requests = []
    const executor = {
      async request({ hostname, path }) {
        assert.equal(hostname, 'github.com')
        requests.push(path)
        if (path === base + '.atom') return '<feed><entry><title>2.0.0</title><link href="/tag/v2.0.0" /></entry></feed>'
        if (path === base + '/latest') return JSON.stringify({ tag_name: 'v2.0.0' })
        assert.equal(path, base + '/download/v2.0.0/latest-mac.yml')
        return JSON.stringify({ version: '2.0.0', files: h.result.updateInfo.files })
      }
    }
    const provider = new GitHubProvider({ owner: 'example', repo: 'browser' }, { allowPrerelease: false }, { platform: 'darwin', executor })
    h.result.updateInfo = await provider.getLatestVersion()
    assert.equal(requests.length, 3)
    h.validateRelease(h.result.updateInfo)
    const paths = provider.resolveFiles(h.result.updateInfo).map(file => file.url.pathname)
    for (const name of ['OpenArc-2.0.0-mac.zip', 'OpenArc-2.0.0-arm64-mac.zip']) assert.ok(paths.includes(base + '/download/v2.0.0/' + name))
    h.scheduleUpdateChecks()
    h.fire(30_000)
    await tick()
    assert.equal(h.downloads, 1)
    h.handoff()
    h.ready()
    await tick()
    assert.deepEqual([h.prompts.length, h.state.updateReady], [0, '2.0.0'], 'A background update waits in the sidebar')
    h.fire(3_600_000)
    assert.equal(h.checks, 1)
    h.app.emit('will-quit')
    assert.equal(h.timers.size, 0)
  }
  for (const change of [
    info => { info.tag = 'v2.0.1' },
    info => { info.version = '2.0.0-beta.1' },
    info => { info.files.pop() },
    info => { info.files[1] = info.files[0] },
    info => { info.files[0].url = '../other.zip' },
    info => { info.files[2].size = 0 },
    info => { info.files[2].sha512 = '' }
  ]) {
    const h = launch()
    change(h.result.updateInfo)
    await h.checkForUpdates(true)
    assert.equal(h.downloads, 0)
    assert.equal(h.prompts[0].type, 'warning')
    h.clean()
  }
  for (const flag of ['oa-isolated-test', 'oa-visible-test', 'use-mock-keychain']) {
    const h = launch([flag, 'user-data-dir'])
    h.scheduleUpdateChecks()
    await h.checkForUpdates(true)
    assert.equal(h.imports, 0)
    assert.equal(h.prompts.length, 0)
    h.clean()
  }
  {
    const h = launch()
    h.state.hasUpdateFeed = false
    h.scheduleUpdateChecks()
    await h.checkForUpdates(true)
    assert.equal(h.imports, 0)
    assert.match(h.prompts[0].message, /manual updates/)
    assert.match(h.prompts[0].detail, /no update feed/)
    assert.equal(h.requests.length, 0)
    h.clean()
  }
  const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status })
  const tagged = (...tags) => json(tags.map(tag_name => ({ tag_name, draft: false, prerelease: true })))
  for (const [releases, message] of [
    // An older suffixed tag of the running version is not an update. A higher patch is, in any order.
    [tagged('v1.0.0-beta.1'), /^No newer version/],
    [tagged('v1.0.0', 'v0.9.9-beta.2', 'v0.10.0'), /^No newer version/],
    [tagged('v1.0.0-beta.1', 'v1.0.1-beta.1', 'v0.9.0', 'nightly'), /^OpenArc 1\.0\.1 is available/],
    [tagged('v1.9.0', 'v1.10.0', 'v1.2.30'), /^OpenArc 1\.10\.0 is available/],
    [json([{ tag_name: 'v3.0.0', draft: true }, null, { tag_name: 7 }, {}, { tag_name: 'v1.0.0' }]), /^No newer version/],
    [tagged('nightly', 'v2', 'v99999999999999999999.0.0', '2.0.0; rm'), /^Could not check/],
    [json([]), /^Could not check/],
    [json({ message: 'v9.0.0' }), /^Could not check/],
    [json(null), /^Could not check/],
    [() => new Response('<html>v9.0.0</html>'), /^Could not check/],
    [json({ message: 'Not Found' }, 404), /^Could not check/],
    [json([{ tag_name: 'v9.0.0' }], 403), /^Could not check/],
    [() => { throw new TypeError('net::ERR_INTERNET_DISCONNECTED') }, /^Could not check/]
  ]) {
    const h = launch([], 'https://github.com/example/browser')
    h.state.hasUpdateFeed = false
    h.releases = releases
    h.scheduleUpdateChecks()
    await h.checkForUpdates()
    assert.equal(h.requests.length, 0)
    await h.checkForUpdates(true)
    assert.equal(h.prompts.length, 1)
    assert.match(h.prompts[0].message, message)
    assert.match(h.prompts[0].detail, /^You have 1\.0\.0\.[^]*https:\/\/github\.com\/example\/browser\/releases$/)
    assert.doesNotMatch(h.prompts[0].detail, /net::|HTTP|not a function|JSON/)
    assert.deepEqual(h.opened, [])
    h.reply = { response: 0 }
    await h.checkForUpdates(true)
    assert.deepEqual(h.opened, ['https://github.com/example/browser/releases'])
    const { url, signal, ...options } = h.requests[0]
    assert.equal(url, 'https://api.github.com/repos/example/browser/releases?per_page=20')
    assert.ok(signal)
    assert.deepEqual(options, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', bypassCustomProtocolHandlers: true })
    assert.deepEqual([h.imports, h.checks, h.downloads, h.installs], [0, 0, 0, 0])
    h.clean()
  }
  // Copies that replace themselves
  const release = (tag_name, prerelease = false) => ({ tag_name, draft: false, prerelease })
  const own = (releases = json([release('v1.0.1'), release('v3.0.0', true), { tag_name: 'v4.0.0', draft: true }])) => {
    const h = launch([], 'https://github.com/example/browser')
    Object.assign(h.state, { hasUpdateFeed: false, selfUpdates: true })
    h.releases = releases
    return h
  }
  {
    const h = own()
    h.scheduleUpdateChecks()
    h.fire(30_000)
    await tick()
    await tick()
    assert.deepEqual(h.staged, ['1.0.1'], 'The newest stable release')
    assert.deepEqual([h.prompts, h.relaunches, h.toasts, h.state.updateReady], [[], [], [], '1.0.1'], 'A background update waits in the sidebar')
    h.fire(3_600_000)
    assert.equal(h.requests.length, 1, 'The staged copy is kept')
    await h.checkForUpdates(true)
    assert.match(h.prompts[0].message, /^OpenArc 1\.0\.1 is ready to install/)
    assert.match(h.prompts[0].detail, /next time you quit[^]*Always Allow/)
    assert.deepEqual([h.relaunches, h.state.updateReady], [[], '1.0.1'], 'Later leaves the pill')
    h.reply = { response: 0 }
    await h.checkForUpdates(true)
    assert.deepEqual([h.staged.length, h.relaunches], [1, [true]])
    h.app.emit('will-quit')
    assert.equal(h.timers.size, 0)
  }
  {
    // Once a day by the clock, across launches. A failed check tries again within the hour.
    const h = own(json([release('v1.0.0')]))
    const hour = async () => { h.fire(3_600_000); for (let i = 0; i < 10; i++) await tick() }
    h.state.updateCheckedAt = Date.now() - 60_000
    h.scheduleUpdateChecks()
    h.fire(30_000)
    await tick()
    await hour()
    assert.equal(h.requests.length, 0, 'Checked already today')
    h.state.updateCheckedAt = Date.now() - 25 * 3_600_000
    h.releases = () => { throw new TypeError('net::ERR_INTERNET_DISCONNECTED') }
    await hour()
    await hour()
    assert.equal(h.requests.length, 2)
    h.releases = json([release('v1.0.0')])
    await hour()
    await hour()
    assert.equal(h.requests.length, 3)
    assert.ok(Date.now() - h.state.updateCheckedAt < 5000)
    h.state.updateCheckedAt = Date.now() + 9e8
    await hour()
    assert.equal(h.requests.length, 4, 'A clock set back')
    h.disable()
    h.enable()
    h.fire(0)
    await tick()
    assert.equal(h.requests.length, 5, 'Turning updates on checks right away')
    h.app.emit('will-quit')
    assert.equal(h.timers.size, 0)
  }
  {
    const h = own(json([release('v1.0.0')]))
    await h.checkForUpdates()
    assert.equal(h.prompts.length, 0)
    await h.checkForUpdates(true)
    assert.match(h.prompts[0].message, /up to date/)
    h.state.settings.autoUpdate = false
    await h.checkForUpdates()
    assert.equal(h.requests.length, 2)
    h.clean()
  }
  for (const [error, detail] of [['net::ERR_FAILED', /^Check your connection/], ['The download doesn’t match its checksum, so nothing was installed.', /checksum/]]) {
    const h = own()
    h.stage = async () => { throw Error(error) }
    await h.checkForUpdates()
    assert.equal(h.prompts.length, 0, 'A background failure stays quiet')
    await h.checkForUpdates(true)
    assert.match(h.prompts[0].detail, detail)
    assert.equal(h.toasts.length, 1)
    h.clean()
  }
  for (const stop of ['off', 'quit']) {
    const h = own()
    h.stage = (_version, _get, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    const check = h.checkForUpdates()
    await tick()
    await tick()
    if (stop === 'off') h.disable()
    else h.app.emit('will-quit')
    await check
    assert.deepEqual([h.prompts, h.relaunches], [[], []])
  }
  {
    const h = own()
    h.failed = '1.0.1'
    h.reply = { response: 0 }
    await h.checkForUpdates()
    assert.match(h.prompts[0].message, /1\.0\.1 could not be installed/)
    assert.deepEqual(h.opened, ['https://github.com/example/browser/releases'])
    h.reply = { response: 1 }
    await h.checkForUpdates()
    assert.equal(h.staged.length, 0, 'The same version waits for a request')
    await h.checkForUpdates(true)
    assert.deepEqual(h.staged, ['1.0.1'])
    h.clean()
  }
  for (const stop of ['timeout', 'quit']) {
    const h = launch([], 'https://github.com/example/browser')
    h.state.hasUpdateFeed = false
    const reply = Promise.withResolvers()
    h.releases = () => reply.promise
    const check = h.checkForUpdates(true)
    await tick()
    assert.equal(h.checkForUpdates(true), check)
    assert.equal(h.requests.length, 1)
    if (stop === 'timeout') {
      assert.equal(h.deadlines[0].delay, 15_000)
      h.deadlines[0].abort()
      await check
      assert.match(h.prompts[0].message, /^Could not check/)
    } else h.app.emit('will-quit')
    reply.resolve(tagged('v2.0.0')())
    await check
    await tick()
    assert.equal(h.prompts.length, stop === 'timeout' ? 1 : 0)
    assert.deepEqual(h.opened, [])
  }
  {
    const h = launch()
    h.state.settings.autoUpdate = false
    h.scheduleUpdateChecks()
    h.scheduleUpdateChecks()
    assert.equal(h.timers.size, 0)
    assert.equal(h.imports, 0)
    h.enable()
    h.enable()
    assert.equal(h.timers.size, 1)
    h.disable()
    assert.equal(h.timers.size, 0)
    h.enable()
    const metadata = Promise.withResolvers()
    h.metadata = metadata.promise
    h.fire(0)
    await tick()
    const joined = h.checkForUpdates(true)
    metadata.resolve({ isUpdateAvailable: false })
    await joined
    assert.equal(h.checks, 1)
    assert.match(h.prompts[0].message, /up to date/)
    h.app.emit('will-quit')
    assert.equal(h.timers.size, 0)
  }
  {
    const h = launch()
    const answer = Promise.withResolvers()
    h.reply = answer.promise
    const check = h.checkForUpdates(true)
    await tick()
    h.ready()
    h.handoff()
    h.ready('http://127.0.0.1:5554')
    await tick()
    assert.equal(h.prompts.length, 0)
    h.ready()
    await tick()
    assert.equal(h.prompts.length, 1)
    assert.match(h.prompts[0].message, /2\.0\.0 is ready/)
    assert.equal(h.checkForUpdates(true), check)
    assert.equal(h.checkForUpdates(true), check)
    answer.resolve({ response: h.prompts[0].cancelId })
    await check
    await h.checkForUpdates()
    assert.equal(h.installs, 0)
    assert.equal(h.prompts.length, 1)
    h.reply = { response: 0 }
    await h.checkForUpdates(true)
    assert.equal(h.prompts.length, 2)
    assert.equal(h.installs, 1)
    assert.equal(h.downloads, 1)
    assert.equal(h.checks, 1)
    h.clean()
  }
  for (const failure of ['native', 'unavailable', 'transfer', 'timeout', 'wrong feed']) {
    const h = launch()
    const transfer = Promise.withResolvers()
    if (failure === 'transfer') h.transfer = transfer.promise
    const check = h.checkForUpdates(true)
    await tick()
    h.client.emit('download-progress', {})
    assert.equal(h.prompts.length, 0)
    if (failure === 'wrong feed') h.feed = 'https://example.test'
    h.handoff()
    await tick()
    if (failure === 'native') h.native.emit('error', new Error('Signature rejected'))
    if (failure === 'unavailable') h.native.emit('update-not-available')
    if (failure === 'transfer') {
      h.ready()
      await tick()
      assert.equal(h.prompts.length, 0)
      transfer.reject(new Error('ZIP transfer failed'))
    }
    if (failure === 'timeout') {
      assert.equal([...h.timers][0].refreshed, 2)
      h.fire(120_000)
    }
    await check
    assert.equal(h.cancellations, 1)
    assert.equal(h.prompts.length, 1)
    assert.equal(h.prompts[0].type, 'warning')
    assert.equal(h.installs, 0)
    h.clean()
    const old = h.feed
    h.feed = 'http://127.0.0.1:5556'
    h.transfer = undefined
    const retry = h.checkForUpdates(true)
    await tick()
    h.handoff()
    h.ready(old)
    await tick()
    assert.equal(h.prompts.length, 1)
    h.ready()
    await retry
    assert.equal(h.prompts.length, 2)
    assert.equal(h.prompts[1].type, 'info')
    assert.equal(h.imports, 1)
    h.clean()
  }
  for (const stop of ['timeout', 'disable', 'quit']) {
    const h = launch()
    const metadata = Promise.withResolvers()
    h.metadata = metadata.promise
    const check = h.checkForUpdates()
    await tick()
    if (stop === 'timeout') h.fire(60_000)
    if (stop === 'disable') h.disable()
    if (stop === 'quit') h.app.emit('will-quit')
    metadata.resolve(h.result)
    await check
    await tick()
    assert.equal(h.downloads, 0)
    assert.equal(h.prompts.length, 0)
    assert.equal(h.timers.size, 0)
  }
  for (const stage of ['transfer', 'joined', 'handoff']) {
    const h = launch()
    const check = h.checkForUpdates()
    await tick()
    if (stage === 'joined') assert.equal(h.checkForUpdates(true), check)
    if (stage === 'handoff') h.handoff()
    h.disable()
    await tick()
    if (stage === 'joined') h.handoff()
    h.ready()
    await check
    assert.equal(h.cancellations, stage === 'transfer' ? 1 : 0)
    assert.equal(h.prompts.length, stage === 'joined' ? 1 : 0)
    assert.equal(h.state.updateReady, stage === 'transfer' ? null : '2.0.0')
    h.clean()
  }
  for (const stop of ['staging', 'prompt', 'late-error']) {
    const h = launch()
    const answer = Promise.withResolvers()
    h.reply = answer.promise
    const check = h.checkForUpdates(true)
    await tick()
    h.handoff()
    if (stop !== 'staging') h.ready()
    await tick()
    if (stop === 'late-error') {
      assert.equal(h.state.updateReady, '2.0.0')
      h.native.emit('error', new Error('Update no longer available'))
      assert.equal(h.state.updateReady, null)
    }
    else h.app.emit('will-quit')
    answer.resolve({ response: 0 })
    await check
    h.ready()
    assert.equal(h.installs, 0)
    assert.equal(h.cancellations, stop === 'staging' ? 1 : 0)
    assert.equal(h.prompts.length, stop === 'staging' ? 0 : 1)
    assert.equal(h.timers.size, 0)
  }
  console.log('Mocked macOS updates passed isolation, coalescing, staged restart, failure, timeout, retry and quit checks')
}

const watchdog = setTimeout(() => { throw Error('Updater fixture stalled') }, 5000)
main().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => clearTimeout(watchdog))
