// Reproduce the signed media journey with main-process event tracing.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fullscreenJourney } from './packaged-fullscreen.mjs'
import { inspectPage, until } from './site-probe.mjs'
import { inspectTest } from './test-profile.mjs'

export async function nativeKeys({ dir, profile, port, pid, owner, front, run, signal }) {
  const setup = join(import.meta.dirname, 'fullscreen-escape.cjs')
  assert.equal(await run('main-eval.mjs', `return require(${JSON.stringify(setup)})(require)`), 'true')
  const bundle = join(import.meta.dirname, '../../../../node_modules/electron/dist/Electron.app')
  const sockets = []
  const instance = { pid, inspect: async () => {
    const pinned = await inspectTest(port)
    assert.equal(pinned.pid, pid)
    return pinned
  } }
  const page = (context, list, matches) => inspectPage(context, list, matches, true)
  const shell = await page(instance, sockets, s => s.startsWith('openarc://ui/?view=shell'))
  const invoke = (...args) => shell.evaluate('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const press = key => {
    signal.throwIfAborted()
    const target = owner()
    assert.ok(target?.visible && target.pid === pid && front() === pid)
    execFileSync(join(dir, 'fullscreen-escape'), [String(pid), bundle, profile, port, key], { timeout: 5000 })
  }
  let result, trace
  try {
    result = await fullscreenJourney({ instance, sockets, shell, invoke, press }, page, until)
  } finally {
    for (const ws of sockets) ws.close()
    const raw = await run('main-eval.mjs', 'return globalThis.__nativeEscape')
    writeFileSync(join(dir, 'key-trace.json'), raw)
    console.log(raw)
    trace = JSON.parse(raw)
  }
  // The Space transition used to consume Escape-up, arming Chromium's 1500 ms hold timer.
  // Require the actual release even on a machine too slow to reproduce the rapid re-entry.
  const exits = trace.flatMap(([, name], i) => name === 'leave' ? [i] : [])
  assert.equal(exits.length, 4)
  for (const i of exits) {
    const end = trace.findIndex(([, name, type], j) => j > i && name === 'window' && type === 'leave-full-screen')
    assert.ok(end > i && trace.slice(i, end).some(([, name, type, key]) => name === 'before-input-event' && type === 'keyUp' && key === 'escape'), 'A fullscreen transition lost Escape-up')
  }
  result.checks.releaseBeforeTransition = true
  return JSON.stringify(result)
}
