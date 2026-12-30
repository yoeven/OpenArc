// Opt in on an unlocked Mac. This brings an isolated window forward and changes Spaces.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'
import { assertTestProfile, assertTestDebugger, testProcess } from './test-profile.mjs'

const pip = process.argv[3] === '--document-pip'
const html = process.argv[3] === '--html'
const keys = process.argv[3] === '--native-keys'
if (process.platform !== 'darwin' || process.argv.length !== (pip || html || keys ? 4 : 3) || process.argv[2] !== '--visible') {
  throw Error('Usage on macOS: node fullscreen-native.mjs --visible [--document-pip | --html | --native-keys]')
}
const prefix = join(tmpdir(), 'oa-native-fullscreen-')
assertTestProfile(prefix)
const dir = mkdtempSync(prefix)
const profile = join(dir, 'profile')
assertTestProfile(profile)
console.log(dir)
if (pip) execFileSync('/usr/bin/swiftc', [join(import.meta.dirname, 'cover-window.swift'), '-o', join(dir, 'cover-window')], { timeout: 60000 })
if (keys) execFileSync('/usr/bin/swiftc', [join(import.meta.dirname, 'fullscreen-escape.swift'), '-o', join(dir, 'fullscreen-escape')], { timeout: 60000 })
const reserve = async () => {
  const socket = createServer()
  await new Promise((ok, fail) => socket.once('error', fail).listen(0, '127.0.0.1', ok))
  return socket
}
const sockets = await Promise.all([reserve(), reserve()])
const [port, inspect] = sockets.map(s => String(s.address().port))
await Promise.all(sockets.map(s => new Promise(done => s.close(done))))
process.env.OA_PROFILE = profile
const controller = new AbortController()
const options = { cwd: import.meta.dirname, encoding: 'utf8', timeout: 90000, env: { ...process.env, OA_PORT: port, OA_INSPECT: inspect } }
const execute = promisify(execFile)
const run = async (script, ...args) => (await execute(process.execPath, [script, ...args], { ...options, signal: controller.signal })).stdout.trim()
const desktop = code => execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', 'ObjC.import("AppKit"); ' + code], { timeout: 5000, encoding: 'utf8' }).trim()
const front = () => Number(desktop('$.NSWorkspace.sharedWorkspace.frontmostApplication.processIdentifier'))
const activate = pid => desktop(`$.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}).activateWithOptions(2)`)
const previous = front()
assert.ok(Number.isInteger(previous) && previous > 0)
assert.ok(!['com.apple.loginwindow', 'com.apple.ScreenSaver.Engine', ''].includes(desktop('ObjC.unwrap($.NSWorkspace.sharedWorkspace.frontmostApplication.bundleIdentifier)')), 'Unlock the desktop before testing')
if (keys) {
  const idle = /"HIDIdleTime" = (\d+)/.exec(execFileSync('/usr/sbin/ioreg', ['-r', '-c', 'IOHIDSystem', '-d', '1'], { encoding: 'utf8' }))
  assert.ok(idle && Number(idle[1]) > 12000000000 && front() === previous, 'Wait for an idle desktop before posting keys')
}
let pid
const owner = () => testProcess({ profile, cdp: port, inspect, visible: true })
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    process.exitCode = code
    controller.abort()
  })
}
try {
  await run('bg-instance.mjs', 'start-visible', port, inspect, profile)
  const current = assertTestDebugger(port)
  assert.ok(current.visible && current.pid === assertTestDebugger(inspect, true).pid)
  pid = current.pid
  const init = 'window.openarc.invoke("settings.update", {onboarded:true,warnBeforeQuit:false}).then(()=>true)'
  assert.equal(await run('cdp-eval.mjs', 'view=shell', init), 'true')
  if (front() === previous) activate(pid)
  await wait(600)
  assert.equal(front(), pid, 'Isolated window lost focus')
  const file = join(import.meta.dirname, pip ? 'document-pip.cjs' : html ? 'html-fullscreen.cjs' : 'fullscreen-media.cjs')
  const data = keys
    ? await (await import('./fullscreen-keys.mjs')).nativeKeys({ dir, profile, port, pid, owner, front, run, signal: controller.signal })
    : await run('main-eval.mjs', `return require(${JSON.stringify(file)})(require, ${JSON.stringify(dir)}, 'visible')`)
  if (data.startsWith('ERROR ')) throw Error(data.slice(6))
  const result = JSON.parse(data)
  writeFileSync(join(dir, 'result.json'), data)
  assert.deepEqual(result.failed, [])
  if (pip) {
    assert.equal(result.checks.nativeOcclusion, true)
    console.log('Document panel opened on native occlusion and closed on return')
  } else {
    assert.equal(result.checks.nativeExit, true)
    console.log(Object.keys(result.checks).length, 'checks passed with', result.calls.length, 'native fullscreen transitions')
  }
} catch (error) {
  if (!controller.signal.aborted) throw error
} finally {
  // Launch Services can outlive an interrupted start. Only close our original test instance.
  for (let i = 0; !pid && i < 20; i++) {
    pid = owner()?.pid
    if (!pid) await wait(100)
  }
  if (pid && owner()?.pid === pid) {
    try {
      if (front() === pid) {
        const restored = activate(previous)
        await wait(250)
        if (restored !== 'true' || front() !== previous) console.warn('Previous application no longer available or focus changed')
      }
    } finally {
      await execute(process.execPath, ['bg-instance.mjs', 'stop', profile], { ...options, timeout: 10000 })
      assert.equal(owner(), undefined, 'Visible test is still running')
    }
  }
}
