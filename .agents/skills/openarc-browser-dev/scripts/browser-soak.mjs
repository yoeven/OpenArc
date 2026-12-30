// After test-isolation and a development build, run browser-soak.mjs --smoke or --minutes=120.
// Add --renderer-loss to replace the first simulated crash with one dedicated renderer exit.
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { completeWorkload, soakOptions, summarizeSoak } from './soak-summary.mjs'
import { assertTestLaunch, assertTestProfile, testProcess } from './test-profile.mjs'

const options = soakOptions(process.argv.slice(2))
const scripts = dirname(fileURLToPath(import.meta.url))
const root = resolve(scripts, '../../../..')
assertTestLaunch()
const build = await readFile(join(root, 'out/main/index.js'))
const mainSHA256 = createHash('sha256').update(build).digest('hex')
const dir = await mkdtemp(join(tmpdir(), 'openarc-soak-'))
console.log(dir)
const profile = join(dir, 'profile')
assertTestProfile(profile)
const env = { ...process.env, OA_PROFILE: profile, OA_LOOPBACK_ONLY: '1' }
delete env.OA_FAKE_MEDIA
delete env.OA_TEST_BROWSER_PID
const execute = promisify(execFile)
const run = async (binary, args, timeout = 45000, signal) => (await execute(binary, args, { env, cwd: root, timeout, signal })).stdout
const node = (name, args, timeout, signal) => run(process.execPath, [join(scripts, name + '.mjs'), ...args], timeout, signal)
const cancel = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => cancel.abort(Error('Interrupted by ' + signal)))

async function ports() {
  const servers = []
  try {
    for (let i = 0; i < 2; i++) {
      const server = createServer()
      await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
      servers.push(server)
    }
    return servers.map(server => String(server.address().port))
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))))
  }
}

async function launch() {
  await mkdir(profile, { mode: 0o700 })
  const original = await lstat(profile)
  const settings = {
    onboarded: true, warnBeforeQuit: false, searchSuggestions: false, developerModeOnLocalhost: false, autoPip: false,
    translateEnabled: false, littleArcGlobalShortcut: false, secureDns: { enabled: false, server: '' },
    proxy: { mode: 'manual', server: 'http://127.0.0.1:1' }
  }
  await writeFile(join(profile, 'state.json'), JSON.stringify({ settings }), { flag: 'wx' })
  await run('/usr/bin/clang', ['-O2', join(scripts, 'soak-energy.c'), '-o', join(dir, 'energy')], 30000, cancel.signal)
  await run('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-t', '16', '-c:v', 'libx264', '-threads', '1', '-crf', '30',
    '-c:a', 'aac', '-b:a', '32k', '-movflags', '+faststart', join(dir, 'clip.mp4')], 30000, cancel.signal)
  const [port, inspect] = await ports()
  env.OA_PORT = port
  env.OA_INSPECT = inspect
  let pid
  let result
  let watchdog
  cancel.signal.throwIfAborted()
  try {
    const startup = await node('bg-instance', ['start', port, inspect, profile], 50000)
    pid = Number(/^patched; pid ([1-9]\d*); /.exec(startup)?.[1])
    if (!pid) throw Error('Browser could not be isolated')
    env.OA_TEST_BROWSER_PID = String(pid)
    await writeFile(join(dir, 'start.log'), startup)
    cancel.signal.throwIfAborted()
    const ready = await node('cdp-eval', ['view=shell', 'window.openarc.invoke("state.get").then(s => s.settings.onboarded && !Object.keys(s.tabs).length)'], 20000, cancel.signal)
    if (ready.trim() !== 'true') throw Error('Expected one fresh onboarded shell')
    const expression = 'return require(' + JSON.stringify(join(scripts, 'soak-workload.cjs')) + ')(require,' + JSON.stringify(dir) + ',' + JSON.stringify(options) + ')'
    const started = Date.now()
    let last = 0
    watchdog = setInterval(async () => {
      const file = await lstat(join(dir, 'samples.jsonl')).catch(() => null)
      if (Date.now() - (file?.mtimeMs ?? started) > 120000) cancel.abort(Error('No progress from isolated browser for 120 seconds'))
      if (file && file.size !== last) {
        last = file.size
        console.log('Sample recorded at', new Date(file.mtimeMs).toISOString())
      }
    }, 30000)
    const data = await node('main-eval', [expression], options.cycles * 60000 + 180000, cancel.signal)
    if (data.startsWith('ERROR ')) throw Error(data.slice(6, 1200))
    result = JSON.parse(data)
    if (!completeWorkload(result, options)) throw Error('Incomplete workload')
  } finally {
    clearInterval(watchdog)
    const live = testProcess({ profile })
    if (pid && live && live.pid !== pid) throw Error('Isolated browser was replaced')
    await node('bg-instance', pid ? ['stop', profile] : ['stop-pending', profile, port, inspect], 15000)
    if (testProcess({ profile })) throw Error('Isolated process still running')
  }
  cancel.signal.throwIfAborted()
  const log = await readFile(join(dir, 'oa-bg-' + port + '.log'), 'utf8')
  const warning = log.match(/MaxListenersExceededWarning|UnhandledPromiseRejection|Uncaught Exception|webRequest stage(?: [^\n]*?)? failed|Failed to save state|native window helper unavailable/i)
  if (warning) throw Error('Browser log contains ' + warning[0])
  const current = await lstat(profile)
  if (!current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) throw Error('Disposable profile changed during the test')
  assertTestProfile(profile)
  await rm(profile, { recursive: true })
  return result
}

const report = { options, mainSHA256, started: new Date().toISOString() }
try {
  report.run = await launch()
} catch (error) {
  report.error = String(cancel.signal.reason?.message ?? error.message).slice(0, 1500)
}
const raw = await readFile(join(dir, 'samples.jsonl'), 'utf8').catch(() => '')
report.ended = new Date().toISOString()
const result = summarizeSoak(report, raw)
await writeFile(join(dir, 'summary.json'), JSON.stringify(result, null, 2) + '\n')
console.log(JSON.stringify(result))
if (result.error) process.exitCode = 1
