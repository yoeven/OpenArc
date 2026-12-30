// Test the packaged event relay without a Node inspector, the Web Store, or system notifications.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { install, openArcProfile } from './ext-conformance/fixture.mjs'
import { assertFreePorts, assertTestLaunch, assertTestProfile, waitForTestWindow } from './test-profile.mjs'

if (process.argv.length !== 3) throw Error('Usage: node packaged-relay.mjs /path/to/OpenArc.app')
const app = assertTestLaunch(process.argv[2])
const profile = openArcProfile('ext')
assertTestProfile(profile)
console.log(profile)
process.env.OA_PROFILE = profile
install(profile, 'ext')
const file = join(profile, 'state.json')
const state = JSON.parse(readFileSync(file, 'utf8'))
state.settings.warnBeforeQuit = false
writeFileSync(file, JSON.stringify(state))
const script = (name, ...args) => execFileSync(process.execPath, [join(import.meta.dirname, name + '.mjs'), ...args], { encoding: 'utf8', timeout: 90000 }).trim()
const until = async (label, check) => {
  const start = performance.now()
  do {
    if (await check()) return
    await wait(200)
  } while (performance.now() - start < 60000)
  throw Error('Timed out waiting for ' + label)
}
const stop = () => script('bg-instance', 'stop', profile)
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
  stop()
  process.exit(signal === 'SIGINT' ? 130 : 143)
})
for (const launch of ['install', 'restart']) {
  const listener = createServer()
  await new Promise((ok, fail) => listener.once('error', fail).listen(0, '127.0.0.1', ok))
  const port = process.env.OA_PORT = String(listener.address().port)
  await new Promise(done => listener.close(done))
  await assertFreePorts(port)
  try {
    execFileSync('open', ['-g', '-n', '--env', 'OA_TEST_WINDOW=desktop', '--stderr', join(profile, launch + '.log'), '-a', app, '--args',
      '--oa-isolated-test', '--use-mock-keychain', '--user-data-dir=' + profile, '--remote-debugging-port=' + port,
      '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--mute-audio'], { timeout: 15000 })
    const instance = await waitForTestWindow(port)
    await until('conformance worker', async () => (await instance.inspect()).targets.some(
      t => t.type === 'service_worker' && t.url === 'chrome-extension://ejidapkgigbacobnbihiaegifkojmedb/sw.js'
    ))
    const results = join(profile, launch + '.json')
    const filter = '^storage[.](local|session)[.]onChanged|^alarms[.]onAlarm fires$'
    console.log(launch, script('ext-conformance/run', port, results, filter))
    const { tests } = JSON.parse(readFileSync(results, 'utf8'))
    assert.equal(Object.keys(tests).length, 3)
    assert.ok(Object.values(tests).every(test => test.ok === true))
    script('cdp-eval', 'view=shell', 'setTimeout(()=>window.openarc.invoke("command.run",{id:"app.quit"}),120); true')
    await until('browser exit', instance.exited)
  } finally {
    stop()
  }
}
