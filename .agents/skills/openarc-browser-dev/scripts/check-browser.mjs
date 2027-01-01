// macOS. Run after electron-vite build. Each fixture gets a new browser process, data directory and ports.
import { execFile } from 'node:child_process'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { testProcess } from './test-profile.mjs'
import { journeyBuild, recordJourney } from './journey-log.mjs'
import publicPush from './push-sites.cjs'

const scripts = dirname(fileURLToPath(import.meta.url))
const root = resolve(scripts, '../../../..')
const groups = {
  startup: ['onboarding', 'import-profiles', 'import-storage', 'profile-archive', 'profile-delete-ui', 'network-editor', 'little-journey', 'little-size', 'close-drafts', 'air-traffic', 'traffic-windows', 'traffic-little', 'traffic-drafts', 'settings-journey', 'appearance-zoom', 'zoom-levels', 'extension-journey', 'extension-site-journey', 'extension-navigation', 'extension-updates', 'webstore-journey', 'internal-routes', 'shortcut-settings', 'restore-tabs', 'restore-after-crash', 'new-window', 'empty-pane', 'private-dock', 'profile-tabs', 'vault-isolation'],
  navigation: ['address-entry', 'bar-actions', 'bar-move', 'bar-context', 'bar-split', 'bar-journey', 'bar-keys', 'bar-page-scroll', 'peek-bar', 'peek-links', 'input-stability', 'search-clear', 'bar-search-scope', 'search-ranking', 'editing-history', 'editing-context', 'draft-protection', 'link-history', 'link-copy', 'find-workflow', 'find-navigation', 'tab-lifecycle', 'tab-bulk-close', 'rapid-tab-undo', 'tab-frame-popups', 'tab-navigation-recovery', 'page-recovery', 'tab-isolation', 'preview-recovery', 'page-stall', 'tab-workflows', 'tab-duplicate-history', 'page-shortcuts', 'developer-mode', 'devtools-journey'],
  sidebar: ['login-responsiveness', 'update-notice', 'sidebar-handoff', 'sidebar-retarget', 'sidebar-switch', 'sidebar-hit-targets', 'sidebar-keyboard', 'sidebar-drag', 'library-spaces', 'sidebar-selection', 'sidebar-picker', 'sidebar-anchors', 'sidebar-windows', 'sidebar-overlay', 'sidebar-rows', 'sidebar-move', 'space-swipe', 'space-menu', 'space-rename', 'swipe-interrupt', 'window-gestures', 'history-swipe'],
  folders: ['folder-motion', 'folder-rename', 'folder-menu', 'folder-data', 'sidebar-mixed', 'sidebar-mixed-menu'],
  site: ['browser-compat', 'web-platform', 'web-apps', 'website-journey', 'payment-fallback', 'site-content', 'translate-journey', 'web-share', 'profile-storage', 'site-storage', 'library-journey', 'print-journey', 'pdf-documents', 'pdf-controls', 'pdf-zoom', 'file-viewers', 'viewer-save', 'automatic-downloads', 'web-dialogs', 'http-auth', 'auth-overlay', 'password-form', 'client-picker', 'connection-errors', 'threat-journey', 'security', 'manual-updates', 'download-flow', 'download-recovery', 'file-transfers', 'silent-toasts', 'passive-huds', 'motion', 'reduced-motion'],
  permissions: ['dialog-keys', 'permission-pages', 'permission-defaults', 'permission-controls', 'site-card', 'prompt-ownership', 'permission-ui', 'popup-geometry', 'popup-journey', 'network-permissions', 'external-protocols', 'web-protocols', 'restricted-files', 'storage-pair', 'native-cookies', 'private-cookies', 'cookie-settings', 'cookie-grant', 'private-notifications', 'local-connections', 'notifications', 'notification-descriptors', 'system-access', 'media-permissions', 'web-push', 'web-push-delivery', 'web-notification-click', 'notification-values'],
  media: ['screen-share', 'site-sound', 'audio-playback', 'html-fullscreen', 'fullscreen-media', 'share-tab', 'webrtc-presentation', 'webrtc-loopback', 'webrtc-document', 'webrtc-fallback', 'call-pip', 'auto-pip-site', 'document-pip', 'meet-pip', 'meet-compact', 'video-pip'],
  lifetime: ['session-lifetime', 'ui-memory', 'memory-saver', 'extension-lifetime', 'profile-lifetime', 'view-lifetime', 'window-lifetime', 'private-ui-lifetime', 'private-windows', 'private-retirement', 'private-downloads', 'private-popup-lifetime', 'private-site-data'],
  engine: ['gpu-recovery', 'display-matrix', 'graphics', 'engine-compat'],
  standalone: ['gpu-recovery-policy', 'embedded-interaction', 'cookie-patterns', 'cookie-rule-storage', 'cookie-reset-races', 'extension-cookie-privacy', 'clear-on-exit', 'soak-summary', 'journey-log', 'site-readiness', 'threat-policy', 'runtime-entitlements', 'private-cleanup', 'push-deployment', 'push-reference', 'chromium-push', 'extension-site-access', 'notification-startup', 'notification-history', 'fullscreen-escape-state', 'sidebar-selection-state', 'source-export', 'release-notices', 'update-metadata', 'zip-check', 'archive-check', 'widevine-startup', 'push-subscriptions', 'pip-displays', 'request-hub-lifetime', 'push-transport', 'test-isolation', 'test-vault-isolation', 'test-proxy-isolation', 'client-certificates', 'certificate-exceptions', 'cache-compression', 'context-lifetime', 'download-lifetime', 'extension-navigation-lifetime', 'extension-panel-lifetime', 'extension-port-lifetime', 'extension-request-lifetime', 'automatic-download-policy', 'web-protocol-policy', 'extension-startup', 'extension-content-optional', 'extension-optional', 'extension-notifications', 'native-consent', 'automation', 'link-format', 'network-preferences', 'profile-erasure', 'consent-scope', 'little-launch', 'extension-tab-updates', 'extension-downloads', 'device-consent', 'device-lifetime', 'drive-upload', 'extension-store', 'extension-archive', 'extension-manager', 'extension-popup', 'request-filter', 'import-regression', 'chromium-login-import', 'bookmark-merge', 'open-tabs', 'install-script', 'password-vault', 'password-manager', 'site-preference-export', 'site-preference-import', 'site-controls-regression', 'network-addresses', 'permission-policy', 'relaunch', 'session-recovery', 'startup-recovery', 'page-metadata', 'release-policy', 'updater-policy', 'self-update', 'browsing-data-policy', 'renderer-lifetime', 'security-policy', 'service-lifetime', 'state-regression']
}

const contextTests = ['context-signup', 'context-login', 'context-signup-private', 'context-login-private']
const pushSites = Object.keys(publicPush.sites)
const optional = [...contextTests, ...pushSites, 'native-pdf-cancel', 'native-image-save', 'native-save-cancel', 'native-window-dialogs']
const smoke = ['test-isolation', 'restore-tabs', 'tab-workflows']
const all = Object.values(groups).flat()
if (new Set(all).size !== all.length) throw Error('Duplicate test registration')
if (smoke.some(name => !all.includes(name))) throw Error('Unknown smoke fixture')
const logWarnings = text => [...new Set(text.match(/MaxListenersExceededWarning|UnhandledPromiseRejection|Uncaught Exception|No handler registered for 'openarc-web-notifications'|webRequest stage(?: [^\n]*?)? failed|Failed to save state|native window helper unavailable/gi) ?? [])]
const names = []
let jobs = 2
let strict = false
let cleanPassed = false
let autopushPort
let firebaseSdk
let chromeReceiver
let googlePush = false
for (const arg of process.argv.slice(2)) {
  if (arg === '--list') {
    console.log('smoke (default)', smoke.join(' '))
    for (const [group, tests] of Object.entries(groups)) console.log(group, tests.join(' '))
    console.log('optional', optional.join(' '))
    console.log('Use --all for the full suite excluding optional fixtures.')
    process.exit(0)
  }
  if (arg === '--strict') strict = true
  else if (arg === '--smoke') names.push(...smoke)
  else if (arg === '--all') names.push(...all)
  else if (arg === '--clean-passed') cleanPassed = true
  else if (/^--jobs=[1-4]$/.test(arg)) jobs = Number(arg.at(-1))
  else if (/^--autopush-port=[1-9]\d{3,4}$/.test(arg)) autopushPort = Number(arg.slice(16))
  else if (/^--firebase-sdk=.+$/.test(arg)) firebaseSdk = resolve(arg.slice('--firebase-sdk='.length))
  else if (/^--chrome-receiver=(stable|testing)$/.test(arg) && !chromeReceiver) chromeReceiver = arg.split('=')[1]
  else if (arg === '--google-push' && !googlePush) googlePush = true
  else if (arg === '--google-site-sender' && !googlePush) googlePush = 'site'
  else if (Object.hasOwn(groups, arg)) names.push(...groups[arg])
  else if (all.includes(arg) || optional.includes(arg)) names.push(arg)
  else throw Error('Unknown suite ' + arg + '. Use --list for options.')
}

if (autopushPort !== undefined && (autopushPort < 1024 || autopushPort > 65535 || names.length !== 1 || names[0] !== 'web-push-delivery')) {
  throw Error('Use --autopush-port=<loopback port> only with web-push-delivery')
}
if (firebaseSdk) {
  if (names.length !== 1 || names[0] !== 'web-push-delivery') throw Error('Use --firebase-sdk=<directory> only with the offline web-push-delivery test')
  const { default: fixture } = await import('./firebase-messaging.cjs')
  fixture.loadSdk(firebaseSdk)
}
if (chromeReceiver) {
  const env = { ...process.env }
  const { receiverOptions } = await import('./chrome-receiver.mjs')
  chromeReceiver = receiverOptions(chromeReceiver, names, env)
}
if (googlePush) publicPush.validateGoogle(names, chromeReceiver, process.env, googlePush)
const output = await mkdtemp(join(tmpdir(), 'openarc-journey-'))
console.log(output)
const queue = Array.from(new Set(names.length ? names : smoke))
const record = !process.env.CI && process.env.OA_TEST_LOG !== '0'
let build = !record || queue.every(name => groups.standalone.includes(name))
  ? `Node ${process.versions.node} standalone`
  : await journeyBuild(root).catch(() => 'build unknown')
if (chromeReceiver) build += ' · Chrome receiver (' + chromeReceiver.kind + ')'
if (googlePush) build += ' · OpenArc direct Google production'
if (googlePush === 'site') build += ' · site sender'
const results = {}
let interrupted = false
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { interrupted = true })
const execute = promisify(execFile)
const run = async (binary, args, env, timeout = 90000) => {
  const { stdout } = await execute(binary, args, { cwd: root, env, maxBuffer: 16 * 1024 * 1024, timeout })
  return stdout
}
const node = (script, args, env, timeout) => run(process.execPath, [join(scripts, script + '.mjs'), ...args], env, timeout)

async function reserve() {
  const listener = createServer()
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok))
  return listener
}

async function browser(name, file, dir) {
  const profile = join(dir, 'profile')
  const env = { ...process.env, OA_PROFILE: profile }
  delete env.OA_FAKE_MEDIA
  if (['media-permissions', 'prompt-ownership', 'document-pip', 'webrtc-document', 'webrtc-fallback'].includes(name)) env.OA_FAKE_MEDIA = '1'
  if (['media-permissions', 'webrtc-document', 'webrtc-fallback', 'extension-navigation', 'extension-updates', 'profile-storage', 'gpu-recovery', 'native-pdf-cancel', 'native-image-save', 'native-save-cancel', 'native-window-dialogs', 'webrtc-presentation', 'web-push-delivery', 'peek-links'].includes(name)) env.OA_LOOPBACK_ONLY = '1'
  if (name === 'native-cookies') {
    await mkdir(profile)
    await writeFile(join(profile, 'state.json'), JSON.stringify({ settings: { thirdPartyCookies: 'block' } }))
  }
  if (name === 'extension-journey') {
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ type: 'spki', format: 'der' })
    const hex = createHash('sha256').update(key).digest('hex').slice(0, 32)
    const id = hex.replace(/./g, digit => String.fromCharCode(97 + parseInt(digit, 16)))
    const folder = join(profile, 'Profiles', 'default', 'Extensions', id, '1_0')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'manifest.json'), JSON.stringify({
      name: 'Interrupted install', key: key.toString('base64'), manifest_version: 3, version: '1', optional_permissions: ['alarms', 'storage', 'idle', 'power', 'system.cpu', 'system.memory', 'scripting', 'offscreen'],
      content_scripts: [{ matches: ['https://fixture.invalid/*'], js: ['missing.js'] }]
    }))
    await writeFile(join(dir, 'interrupted-id'), id)
  }
  if (['native-window-dialogs', 'native-save-cancel'].includes(name)) env.OA_TEST_SHEETS = '1'
  const addon = name === 'page-shortcuts' ? 'key-test'
    : ['web-dialogs', 'http-auth', 'client-picker', 'native-image-save', 'native-save-cancel', 'native-window-dialogs'].includes(name) && 'prompt-test'
  if (addon) {
    const helper = join(dir, addon + '.node')
    await run('clang', ['-fobjc-arc', '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=oa_prompt_test',
      '-I' + resolve(dirname(process.execPath), '../include/node'), '-bundle', '-undefined', 'dynamic_lookup',
      '-framework', 'AppKit', join(scripts, addon + '.m'), '-o', helper], env)
    await run('codesign', ['--force', '--sign', '-', helper], env)
  }
  if (name === 'restore-after-crash') (await import('./restore-after-crash.cjs')).default.prepare(dir)
  if (['file-viewers', 'native-pdf-cancel'].includes(name)) await (await import('./' + name + '.cjs')).default.prepare(dir, env, run)
  if (name === 'video-pip') {
    await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=480x270:rate=12',
      '-t', '60', '-c:v', 'libx264', '-crf', '30', '-an', '-movflags', '+faststart', join(dir, 'clip.mp4')], env)
  }
  const ports = await Promise.all([reserve(), reserve()])
  const [port, inspect] = ports.map(p => String(p.address().port))
  env.OA_PORT = port
  env.OA_INSPECT = inspect
  await Promise.all(ports.map(p => new Promise(r => p.close(r))))
  let result
  let started = false
  let original
  try {
    const startup = await node('bg-instance', ['start', port, inspect, profile], env, 50000)
    started = true
    await writeFile(join(dir, 'start.log'), startup)
    if (!/^patched; pid [1-9]\d*; /u.test(startup)) throw Error('Browser could not be isolated')
    if (cleanPassed) original = await lstat(profile)
    if (name !== 'onboarding') {
      const ready = await node('cdp-eval', ['view=shell', 'window.openarc.invoke("settings.update", {onboarded:true,warnBeforeQuit:false}).then(()=>true)'], env)
      if (ready.trim() !== 'true') throw Error('Shell did not initialize')
    }
    let extra = ''
    if (contextTests.includes(name)) extra = ', ' + JSON.stringify(name.slice(8))
    if (name === 'web-push-delivery') extra = ', ' + autopushPort + ', ' + JSON.stringify(firebaseSdk)
    if (pushSites.includes(name)) extra = ', undefined, undefined, ' + JSON.stringify(name) + ', ' + JSON.stringify(chromeReceiver) + ', ' + JSON.stringify(googlePush)
    const expression = 'return require(' + JSON.stringify(file) + ')(require, ' + JSON.stringify(dir) + extra + ')'
    const data = await node('main-eval', [expression], env, chromeReceiver ? 300000 : 180000)
    await writeFile(join(dir, 'result.json'), data)
    if (data.startsWith('ERROR ')) throw Error(data.slice(6, 1000))
    result = JSON.parse(data)
    if (!result || Array.isArray(result) || typeof result !== 'object' || result.error ||
        !result.checks || Array.isArray(result.checks) || typeof result.checks !== 'object' || !Object.keys(result.checks).length ||
        !Array.isArray(result.failed) || !Array.isArray(result.gaps ?? []) || !Array.isArray(result.warnings ?? [])) {
      throw Error('Fixture must return named checks and a failed array')
    }
    if (result.failed.length) throw Error('Failed checks ' + JSON.stringify(result.failed))
    const failed = Object.entries(result.checks).filter(([, ok]) => ok !== true).map(([key]) => key)
    if (failed.length) throw Error('Assertions did not pass: ' + failed.join(', '))
  } finally {
    await node('bg-instance', started ? ['stop', profile] : ['stop-pending', profile, port, inspect], env, 15000)
  }
  const log = await readFile(join(dir, 'oa-bg-' + port + '.log'), 'utf8')
  const warnings = [...(result.warnings ?? []), ...logWarnings(log)]
  const gaps = [...(result.gaps ?? [])]
  if (result.deliveryTested === false) gaps.push('remote delivery untested')
  if (original && !warnings.length && !gaps.length && !interrupted) {
    // Only this fixture's newly created, stopped profile. Keep logs, screenshots and failed runs.
    if (testProcess({ profile })) throw Error('Test process still owns its profile')
    const current = await lstat(profile)
    if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) throw Error('Disposable profile changed during the test')
    await rm(profile, { recursive: true })
  }
  return { checks: Object.keys(result.checks).length, gaps, warnings }
}

// Another desktop-level window can cover a returning tab and legitimately reopen its picture-in-picture panel.
const exclusive = name => ['gpu-recovery', 'native-pdf-cancel', 'native-image-save', 'native-save-cancel', 'native-window-dialogs', 'webrtc-presentation', 'webrtc-document', 'webrtc-fallback', 'call-pip', 'auto-pip-site', 'document-pip', 'meet-pip', 'meet-compact', 'video-pip'].includes(name)
async function worker(serial) {
  while (!interrupted && queue.length && exclusive(queue[0]) === serial) {
    const name = queue.shift()
    const dir = join(output, name)
    const nodeTest = name === 'soak-summary' || name === 'journey-log'
    const fixture = contextTests.includes(name) ? 'context-auth' : pushSites.includes(name) ? 'web-push-delivery' : name
    const file = join(scripts, fixture + (nodeTest ? '.test.mjs' : '.cjs'))
    const start = performance.now()
    await mkdir(dir)
    try {
      if (groups.standalone.includes(name)) {
        const args = [file]
        if (['renderer-lifetime', 'extension-request-lifetime', 'request-hub-lifetime'].includes(name)) args.unshift('--expose-gc')
        if (nodeTest) args.unshift('--test', '--test-reporter=spec')
        if (name === 'push-reference') args.push('--self-test')
        // release-policy signs and compares many small archives. It took over 4 minutes on a busy Mac.
        const { stdout, stderr } = await execute(process.execPath, args, { cwd: root, timeout: name === 'release-policy' ? 480_000 : 90_000, maxBuffer: 16 * 1024 * 1024 })
        await writeFile(join(dir, 'test.log'), stdout + stderr)
        if (!stdout.trim()) throw Error('No completion output from standalone fixture')
        results[name] = { warnings: logWarnings(stdout + stderr) }
      } else results[name] = await browser(name, file, dir)
      const { gaps, warnings } = results[name]
      const outstanding = gaps?.length || warnings?.length
      if (strict && outstanding) process.exitCode = 1
      console.log(gaps?.length ? 'GAP' : warnings?.length ? 'WARN' : 'PASS', name, gaps?.length ? 'gaps ' + gaps.join(', ') : '', warnings?.length ? 'warnings ' + warnings.join(', ') : '')
    } catch (err) {
      const message = [err.message, err.stderr, err.stdout].filter(Boolean).join('\n')
      results[name] = { error: message.slice(0, 1000) }
      await writeFile(join(dir, 'failure.log'), message)
      console.error('FAIL', name, message.split('\n')[0].slice(0, 200))
      if (groups.standalone.includes(name)) {
        const detail = err.stderr?.trim() || err.stdout?.trim()
        if (detail) console.error(detail.slice(-3000).replace(/^/gm, '  | '))
      }
      process.exitCode = 1
    }
    results[name].ms = Math.round(performance.now() - start)
  }
}

while (!interrupted && queue.length) {
  const serial = exclusive(queue[0])
  await Promise.all(Array.from({ length: serial ? 1 : jobs }, () => worker(serial)))
}
if (interrupted) process.exitCode = 1
const summary = { interrupted, results, remaining: queue }
await writeFile(join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n')
if (record) await recordJourney(root, build, summary).catch(() => console.warn('Could not append release/TEST_RUNS.md. The temporary summary is still available.'))
const values = Object.values(results)
const complete = values.filter(v => !v.error && !v.gaps?.length && !v.warnings?.length).length
const pending = values.filter(v => v.gaps?.length || v.warnings?.length).length
console.log(complete + '/' + values.length + ' passed, ' + pending + ' with gaps or warnings, ' + values.reduce((n, v) => n + (v.checks || 0), 0) + ' named checks')
