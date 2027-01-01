// Exercise the app's quit handlers without closing a browser or starting another process.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const tick = () => new Promise(resolve => setImmediate(resolve))
const preventable = () => ({ preventDefault() { this.defaultPrevented = true } })

function launch(args = [], { platform, isPackaged = true, isolated = false, encrypt } = {}) {
  const proc = { platform, argv: ['OpenArc', ...args], defaultApp: args[0] === '/dev/out/main/index.js', cwd: () => '/fixtures' }
  const steps = []
  const saved = { activeSpaceId: 'origin', kind: 'main' }
  const bounds = { x: -1210, y: 50, width: 1050, height: 770 }
  const store = {
    state: { settings: { warnBeforeQuit: true }, profiles: [], spaces: [{ profileId: 'default', name: 'Default' }] },
    load() {},
    rememberWindow(w, rect) {
      assert.equal(w.kind, 'main')
      store.selection = w.activeSpaceId
      store.bounds = rect
    },
    persistNow: () => { store.persisted = store.selection }
  }
  const prompts = []
  const startup = Promise.withResolvers()
  const timers = new Map()
  const warnings = []
  const opened = []
  const sessions = new Map()
  const cleanup = []
  const backups = []
  const autoUpdater = new EventEmitter()
  const app = Object.assign(new EventEmitter(), {
    isPackaged,
    exit: code => steps.push('exit ' + code),
    commandLine: { hasSwitch: flag => flag === 'user-data-dir', getSwitchValue: () => '', appendSwitch() {} },
    setName() {},
    enableSandbox() {},
    requestSingleInstanceLock: () => true,
    whenReady: () => startup.promise,
    cancel: false,
    cancelWindow: false,
    relaunches: 0,
    installs: [],
    compressions: 0,
    relaunch(options) {
      assert(app.exiting)
      app.relaunches++
      app.restartOptions = options
    },
    quit() {
      const event = preventable()
      app.emit('before-quit', event)
      if (event.defaultPrevented || app.cancelWindow) return
      app.closed = true
      saved.activeSpaceId = 'other'
      store.selection = 'other'
      store.bounds = null
      app.emit('will-quit', event)
      if (event.defaultPrevented) return
      app.exiting = true
      app.emit('quit', event, 0)
    }
  })
  const dialog = { showMessageBoxSync: opts => {
    prompts.push(opts.buttons[0])
    app.lastPrompt = opts
    if (opts.buttons[0] === 'Quit OpenArc') return app.continueSignedOut ? 1 : opts.defaultId
    if (opts.buttons[0] === 'Continue Downloading') {
      assert.equal(opts.defaultId, 0)
      assert.equal(opts.cancelId, 0)
      app.downloadPrompt = opts
      return app.acceptDownloads ? 1 : opts.cancelId
    }
    return app.cancel ? opts.cancelId : 0
  } }
  const main = { state: saved, placement: () => bounds, newTab: options => opened.push(options.url), reveal: mode => opened.push(mode) }
  const windows = {
    all: () => app.closed ? [] : [{ state: saved, hasLocalDrafts: app.drafts }],
    anyMain: () => app.closed ? null : main,
    linkWindow: () => app.closed ? null : main,
    focused: () => app.closed ? null : main,
    createMain(options) { opened.push(['main', options]); return main },
    createLittle(options) { opened.push(['little', options]) }
  }
  const noop = () => {}
  const mocks = {
    './nativeWindows': { nativeWindows: () => null },
    './storageImport': { applyPendingStorageImports: () => ({ applied: 0 }), hasPendingSessionCookies: () => false, dropImportBackups(id) {
      backups.push(id)
      return store.lockedBackup ? Promise.reject(Error('Synthetic locked backup')) : Promise.resolve()
    } },
    './profiles': { privateDownloadsOnQuit: () => app.pendingDownloads ?? 0, usedProfileSessions: () => [...sessions], cleanUserAgent: s => s, initProfiles: () => steps.push('profiles') },
    './vaultIsolation': { isolatedTestVault: isolated },
    './clearOnExit': { clearOnExit(session, mode, domains) {
      const task = Promise.withResolvers()
      cleanup.push({ session, mode, domains, task })
      return task.promise
    } },
    './siteData': { flushLocalIndexes() { store.flushed = true } },
    './extapi/data': { flushExtensionDownloads() { store.downloadFlushes = (store.downloadFlushes ?? 0) + 1 } },
    electron: {
      app, autoUpdater, protocol: { registerSchemesAsPrivileged() {} }, dialog, nativeTheme: new EventEmitter(),
      components: { whenReady: () => Promise.resolve() },
      safeStorage: { encryptStringAsync: encrypt },
      session: { get defaultSession() {
        steps.push('session')
        return { setUserAgent: noop, getUserAgent: () => 'test' }
      } }
    },
    './store': { store, readSavedState: () => null },
    './windows': { windows },
    './perf': { mark: noop },
    './uiSecurity': { refuseRemoteDebugging: noop },
    './tabs': { tabs: { waitForWidevine: noop } },
    './startupRecovery': { beginSession() { steps.push('marker') } },
    './errorPages': { setupCertificateErrors: noop },
    './ipc': { registerIpc: noop },
    './commands': { refreshDefaultBrowser: noop },
    './menu': { rebuildMenu: noop, watchMenuInputs: noop },
    './dock': { discardCustomDockIcon: noop },
    './archive': { startMaintenance: noop },
    './updater': { scheduleUpdateChecks: noop },
    './cacheCompression': {
      stopCompressingCaches: () => {},
      compressCachesWhenAway: () => {},
      compressCachesAfterQuit() { assert(app.exiting && app.installs.length); app.compressions++ }
    },
    './selfUpdate': { installStagedUpdate() { app.installs.push([app.exiting, store.downloadFlushes, app.relaunches]) } },
    './littleArcShortcut': { watchLittleArcGlobalShortcut: noop },
    './pip': { pip: { init: noop } }
  }
  function load(name) {
    const source = readFileSync('src/main/' + name + '.ts', 'utf8')
    const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
    const result = {}
    const dependency = key => mocks[key] ?? (key.startsWith('node:') ? require(key) : {})
    const schedule = (fn, ms) => { timers.set(fn, ms); return fn }
    Function('exports', 'require', 'process', 'setTimeout', 'clearTimeout', 'console', code)(
      result, dependency, proc, schedule, fn => timers.delete(fn), { warn: message => warnings.push(message) }
    )
    return result
  }
  const secrets = mocks['./secrets'] = load('secrets')
  mocks['./webNotifications'] = { retryNotificationSaves() { store.retriedSaves = (store.retriedSaves ?? 0) + 1 } }
  const settings = mocks['./browserSettings'] = load('browserSettings')
  mocks['./clientCertificates'] = load('clientCertificates')
  mocks['./gpuRecovery'] = load('gpuRecovery')
  load('index')
  assert.equal(app.listenerCount('select-client-certificate'), 1)
  const help = () => {
    let menu
    mocks.electron.Menu = { buildFromTemplate: template => template, setApplicationMenu: template => { menu = template } }
    for (const name of ['commands', 'help', 'spaceIcons']) mocks['@shared/' + name] = load('../shared/' + name)
    store.state.settings.shortcuts = {}
    mocks['./shortcuts'] = load('shortcuts')
    load('menu').rebuildMenu()
    menu.find(entry => entry.role === 'help').submenu.find(entry => entry.label === 'OpenArc Help').click()
  }
  const start = async () => {
    startup.resolve()
    await tick()
    assert.deepEqual(opened.splice(0), [['main', { blank: true }]])
  }
  return { secrets, app, autoUpdater, prompts, store, bounds, saved, windows, restart: settings.relaunch, start, sessions, cleanup, backups, help, timers, warnings, opened, steps, ready: startup.resolve }
}

for (const warnBeforeQuit of [false, true]) {
  for (const relaunch of [false, true]) {
    const { app, prompts, store, restart, windows } = launch()
    store.state.settings.warnBeforeQuit = warnBeforeQuit
    app.pendingDownloads = relaunch ? 3 : 1
    const quit = relaunch ? restart : app.quit
    quit()
    assert(!app.exiting)
    assert(!windows.downloadQuitApproved)
    assert.equal(store.downloadFlushes, undefined)
    assert.match(app.downloadPrompt.detail, relaunch ? /3 Incognito downloads/ : /An Incognito download/)
    assert.equal(app.downloadPrompt.buttons[1], relaunch ? 'Cancel Downloads and Restart' : 'Cancel Downloads and Quit')
    app.acceptDownloads = true
    quit()
    assert(app.exiting && windows.downloadQuitApproved)
    assert.equal(app.relaunches, Number(relaunch))
    assert.equal(app.compressions, Number(!relaunch), 'Caches are compressed only when OpenArc stays closed')
    assert.deepEqual(prompts, ['Continue Downloading', 'Continue Downloading'])
    setImmediate(() => assert.equal(windows.downloadQuitApproved, false))
  }
}

for (const downloads of [0, 1]) {
  const { app, store, prompts, windows } = launch()
  store.state.settings.warnBeforeQuit = false
  app.drafts = true
  app.pendingDownloads = downloads
  app.cancel = true
  app.quit()
  assert(!app.exiting && !windows.quitting)
  assert.match(app.lastPrompt.detail, /Unsaved changes/)
  assert.equal(app.lastPrompt.defaultId, app.lastPrompt.cancelId)
  app.cancel = false
  app.acceptDownloads = true
  app.quit()
  assert(app.exiting && windows.quitting)
  assert.equal(prompts.length, 2)
}

for (const cancelled of [true, false]) {
  const { app, autoUpdater, prompts, store, bounds, saved } = launch()
  autoUpdater.emit('before-quit-for-update')
  assert.equal(store.persisted, 'origin')
  saved.activeSpaceId = 'switched'
  app.closed = !cancelled
  app.quit()
  assert.equal(store.persisted, cancelled ? 'switched' : 'origin')
  assert.equal(app.relaunches, 0)
  assert.deepEqual(store.bounds, bounds)
  assert.ok(store.flushed)
  assert.equal(store.downloadFlushes, 1)
  assert.deepEqual(prompts, cancelled ? ['Quit'] : [])
}
for (const reason of ['cancel', 'cancelWindow']) {
  const { app, prompts, restart, store, saved, windows } = launch()
  app[reason] = true
  restart()
  assert.equal(app.relaunches, 0)
  assert(!app.exiting)
  assert.equal(!!windows.quitting, reason === 'cancelWindow')
  assert.equal(store.downloadFlushes, undefined)
  app[reason] = false
  saved.activeSpaceId = 'switched-after-cancel'
  app.quit()
  assert(app.exiting)
  assert.equal(windows.quitting, true)
  setImmediate(() => assert.equal(windows.quitting, false))
  assert.equal(store.downloadFlushes, 1)
  assert.equal(store.persisted, 'switched-after-cancel')
  assert.equal(app.relaunches, 0)
  assert.deepEqual(prompts, ['Restart', 'Quit'])
}
for (const warnBeforeQuit of [true, false]) {
  for (const relaunch of [true, false]) {
    const { app, prompts, store, bounds, restart } = launch()
    store.state.settings.warnBeforeQuit = warnBeforeQuit
    if (relaunch) restart()
    else app.quit()
    assert.equal(app.relaunches, relaunch ? 1 : 0)
    assert.equal(store.downloadFlushes, 1)
    assert.equal(store.persisted, 'origin')
    assert.deepEqual(store.bounds, bounds)
    assert.deepEqual(prompts, warnBeforeQuit ? [relaunch ? 'Restart' : 'Quit'] : [])
  }
}
// Restart Now in the update prompt already asked. Unsaved work and Incognito downloads still stop it.
for (const [state, expected] of [[{}, []], [{ drafts: true }, ['Restart']], [{ pendingDownloads: 1, acceptDownloads: true }, ['Continue Downloading']]]) {
  const { app, prompts, restart, store } = launch()
  store.state.settings.warnBeforeQuit = true
  Object.assign(app, state, { cancelWindow: true })
  restart(true)
  assert.deepEqual([app.installs, app.relaunches], [[], 0], 'A page kept the app open')
  prompts.length = 0
  app.cancelWindow = false
  restart(true)
  assert.deepEqual(prompts, expected)
  assert.deepEqual([app.installs, app.relaunches], [[[true, 1, 0]], 1], 'The new copy goes in after saving and before reopening')
}
{
  const { app, prompts, restart } = launch()
  app.cancelWindow = true
  restart(true)
  app.cancelWindow = false
  app.quit()
  assert.deepEqual([prompts, app.installs.length, app.relaunches], [['Quit'], 1, 0], 'A later quit asks again, installs and stays closed')
}
const targets = ['https://example.invalid/', 'HTTP://example.invalid/a?b#c', 'file:///tmp/a%20b.txt', 'a b.HtMl', '/tmp/file.htm', 'page.xhtml', 'page.shtml', 'report.PDF', './image.svg', 'photo.PNG', './photo.jpeg', '📷.avif', 'data.json', 'notes.md', 'app.js', 'style.css', 'sample #1.wav', 'video.webm', 'sound.mp3']
const flags = ['--user-data-dir=/fixtures/test.pdf', '--use-mock-keychain', '--oa-isolated-test', '--remote-debugging-port=9305', '--other=https://example.invalid/', '--ignore.pdf']
const unsupported = ['ftp://example.invalid/document.pdf', 'openarc://settings/', 'https://', 'javascript:void(0)', 'javascript:script.js', '--path=photo.png', 'archive.zip', 'document.docx', './file.pdf.bak', 'ordinary argument']
for (const prefix of [[], ['/dev/out/main/index.js'], ['.']]) {
  const { app, restart } = launch([...prefix, ...targets, ...flags, ...targets, ...unsupported])
  restart()
  assert.deepEqual(app.restartOptions, { args: [...prefix, ...flags, ...unsupported] })
}
const consumed = launch(targets)
consumed.restart()
assert.deepEqual(consumed.app.restartOptions, { args: [] })

async function checkCleanup(outcome, relaunch) {
  const { app, prompts, store, bounds, restart, start, sessions, cleanup, backups, help, timers, warnings, opened } = launch(flags)
  await start()
  store.lockedBackup = outcome === 'locked backup'
  for (const id of ['default', 'explicit', 'untouched', 'removed']) sessions.set(id, { id })
  const rule = (id, mode, domains = []) => ({ id, cookieRules: { onExit: { mode, domains } } })
  store.state.profiles = [rule('default', 'clear'), rule('explicit', 'allow', ['example.com']), rule('untouched', 'allow'), rule('unused', 'clear')]
  if (!relaunch) {
    for (const reason of ['cancel', 'cancelWindow']) {
      app[reason] = true
      restart()
      app[reason] = false
      assert(!app.closed && !app.exiting && !cleanup.length && !timers.size)
      app.emit('open-url', preventable(), 'https://example.invalid/')
      assert.deepEqual(opened.splice(0), ['https://example.invalid/', 'tab'])
    }
    assert.deepEqual(prompts.splice(0), ['Restart', 'Restart'])
  }
  if (relaunch) restart()
  else app.quit()
  assert(app.closed && !app.exiting)
  assert.deepEqual(cleanup.map(({ session, mode, domains }) => [session, mode, domains]), [
    [sessions.get('default'), 'clear', []],
    [sessions.get('explicit'), 'allow', ['example.com']]
  ])
  assert.deepEqual(backups, ['default'], 'Clearing all site data also clears what an import set aside')
  assert.deepEqual([...timers.values()], [45_000])
  app.pendingDownloads = 1
  app.quit()
  restart()
  const pending = preventable()
  app.emit('will-quit', pending)
  assert(pending.defaultPrevented)
  for (const little of [true, false]) {
    store.state.settings.openExternalLinksInLittleArc = little
    const link = preventable()
    const file = preventable()
    app.emit('open-url', link, 'https://example.invalid/while-closing')
    app.emit('open-file', file, '/fixtures/while-closing.pdf')
    assert(link.defaultPrevented && file.defaultPrevented)
    app.emit('second-instance', {}, ['OpenArc', 'new.html'], '/fixtures')
    app.emit('second-instance', {}, ['OpenArc'], '/fixtures')
    app.emit('activate')
    help()
  }
  assert.deepEqual(opened, [], 'Nothing may open a window while site data is being cleared')
  cleanup[0].task.resolve()
  await tick()
  assert(!app.exiting && !app.relaunches && !store.downloadFlushes)
  const [expire] = timers.keys()
  if (outcome === 'timeout') {
    expire()
    assert(app.exiting)
    cleanup[1].task.resolve()
  } else if (outcome === 'failure') cleanup[1].task.reject(Error('Synthetic failure'))
  else cleanup[1].task.resolve()
  await tick()
  assert(app.exiting && !timers.size)
  assert.equal(cleanup.length, 2)
  assert.equal(backups.length, 1)
  assert.equal(store.downloadFlushes, 1)
  assert.equal(store.persisted, 'origin')
  assert.deepEqual(store.bounds, bounds)
  assert.equal(app.relaunches, Number(relaunch))
  if (relaunch) assert.deepEqual(app.restartOptions, { args: flags })
  assert.deepEqual(prompts, [relaunch ? 'Restart' : 'Quit'])
  assert.deepEqual(warnings, outcome === 'success' ? [] : ['Some site data could not be cleared on quit'])
}

// Chromium deletes cookies it cannot decrypt, so a refused key must be handled before any session or crash marker.
async function checkKeychain() {
  for (const continueSignedOut of [false, true]) {
    const read = Promise.withResolvers()
    let reads = 0
    const { app, prompts, opened, steps, ready } = launch([], { platform: 'darwin', encrypt: () => { reads++; return read.promise } })
    app.continueSignedOut = continueSignedOut
    ready()
    await tick()
    assert.deepEqual(steps, [], 'Wait for the Keychain answer before opening a session')
    read.reject(Error('Synthetic denial'))
    await tick()
    assert.equal(reads, 1)
    assert.deepEqual(prompts, ['Quit OpenArc'])
    const { message, detail, buttons, defaultId, cancelId } = app.lastPrompt
    assert.match(message + detail, /Quit, reopen OpenArc and choose Always Allow for “OpenArc Safe Storage”[^]+signed out of every site/)
    assert.deepEqual([buttons.length, defaultId, cancelId], [2, 0, 0])
    if (continueSignedOut) {
      assert.deepEqual(steps.slice(-2), ['marker', 'profiles'])
      assert.equal(opened.length, 1)
    } else {
      assert.deepEqual(steps, ['exit 1'])
      assert.deepEqual(opened, [])
    }
  }
  const allowed = { platform: 'darwin', encrypt: async () => Buffer.from('v10') }
  for (const options of [allowed, { ...allowed, isolated: true }, { ...allowed, isPackaged: false }, { ...allowed, platform: 'linux' }]) {
    let reads = 0
    const { prompts, start, steps } = launch([], { ...options, encrypt: () => { reads++; return options === allowed ? allowed.encrypt() : Promise.reject(Error('No Keychain in tests')) } })
    await start()
    assert.equal(reads, Number(options === allowed))
    assert.deepEqual(prompts, [])
    assert.deepEqual(steps.slice(-2), ['marker', 'profiles'])
  }
}

async function run() {
  await checkKeychain()
  const idle = launch()
  await idle.start()
  idle.sessions.set('default', {})
  idle.store.state.profiles = [{ id: 'default' }, { id: 'unused', cookieRules: { onExit: { mode: 'clear', domains: [] } } }]
  idle.app.quit()
  assert(idle.app.exiting && !idle.cleanup.length && !idle.backups.length && !idle.timers.size)
  // Passwords, cards and alerts are encrypted before they are written. A quit in between must not lose them.
  const saving = launch()
  await saving.start()
  const write = Promise.withResolvers()
  void saving.secrets.finishBeforeQuit(write.promise).catch(() => undefined)
  saving.app.quit()
  await tick()
  assert(!saving.app.exiting && saving.store.retriedSaves === 1)
  write.reject(Error('Synthetic full disk'))
  await tick()
  assert(saving.app.exiting && !saving.timers.size && saving.store.retriedSaves === 1)
  const windowless = launch()
  await windowless.start()
  windowless.app.closed = true
  windowless.help()
  assert.equal(windowless.opened[0][0], 'main')
  assert.match(windowless.opened[0][1].url, /^(https|openarc):/)
  await checkCleanup('success', true)
  await checkCleanup('failure', false)
  await checkCleanup('timeout', true)
  await checkCleanup('locked backup', false)
  console.log('Quit and restart confirmation, cancellation, focused selection, launch arguments, refused Keychain access and pending site data cleanup passed')
}

run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
