// Offline only. No Electron, profile, debugger, compiler or energy helper.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { soakOptions, summarizeSoak } from './soak-summary.mjs'

const encode = rows => rows.map(row => JSON.stringify(row) + '\n').join('')
function fixture(...flags) {
  const options = soakOptions(flags)
  const { cycles, rendererLoss, smoke } = options
  const run = {
    cycles, profiles: 3, regularTabs: 18, closedPrivatePages: cycles, retainedPrivatePages: 0,
    elapsedMs: cycles * (smoke ? 12000 : 60000) + 200, actualRendererExits: Number(rendererLoss), simulatedCrashes: cycles - Number(rendererLoss),
    checks: { regularStorage: true, navigateAndBack: true, pausedLoginDraft: true, crashRecovery: true, mediaPlayback: true, privateGroups: true, allTabsLive: true }
  }
  const report = { options, run }
  const rows = []
  let elapsedMs = 1234
  const add = (cycle, phase, intervalMs, timingMs = {}) => {
    elapsedMs += intervalMs ?? 0
    rows.push({
      cycle, phase, elapsedMs, intervalMs, timingMs,
      mainPrivateKB: 5000 + cycle, mainHeapKB: 1000, workingSetKB: 32000, processes: 10, renderers: 7, views: 18,
      cpuPercent: intervalMs ? 3 : null, wakeupsPerSecond: intervalMs ? 2 : null,
      estimatedMilliwatts: null, matchedEnergyProcesses: 0, exitedProcesses: 0, onBattery: cycle === 0, thermal: 'nominal'
    })
  }
  add(0, 'baseline', null)
  for (let cycle = 1; cycle <= cycles; cycle++) {
    add(cycle, 'navigation', 100, { select0: 1, select1: 2, select2: 3, navigateAndBack0: 20, navigateAndBack1: 18, navigateAndBack2: 22 })
    add(cycle, 'stalledLogin', 900, { switchMs: cycle * 2 })
    add(cycle, rendererLoss && cycle === 1 ? 'rendererLoss' : 'simulatedCrash', 200, { switchMs: 2, cardMs: 10, reloadMs: 80 })
    add(cycle, 'mediaStart', 200)
    add(cycle, 'media', smoke ? 1500 : 6000, { shellMs: 1, shellAndPageMs: 2 })
    rows.at(-1).media = { playedSeconds: smoke ? 1.5 : 6, frames: smoke ? 18 : 72, dropped: 1, visibility: 'visible' }
    add(cycle, 'beforePrivate', 100)
    add(cycle, 'incognito', 400, { openMs: 250, closeMs: 30 })
    add(cycle, 'settled', smoke ? 8600 : 52100)
  }
  add(cycles, 'postCollection', 200)
  return { report, rows }
}

test('120 cycles, one actual renderer loss, 119 simulated and no estimated energy', () => {
  const { rows, report } = fixture('--minutes=120', '--renderer-loss')
  const { error, summary } = summarizeSoak(report, encode(rows))
  assert.equal(error, undefined)
  assert.equal(summary.samples, 962)
  assert.equal(summary.completedCycles, 120)
  assert.equal(summary.baselineToLastSampleMs, 7200200)
  assert.deepEqual(summary.cycleMs, { n: 120, median: 60000, p95: 60000, max: 60000 })
  assert.equal(summary.phases.rendererLoss.intervalMs.n, 1)
  assert.equal(summary.phases.simulatedCrash.intervalMs.n, 119)
  assert.deepEqual(summary.phases.stalledLogin.timingMs.switchMs, { n: 120, median: 121, p95: 228, max: 240 })
  assert.equal(summary.memory.afterFirstCycle.mainPrivateKB, 119)
  assert.equal(summary.memory.afterCollection.mainPrivateKB, 120)
  assert.deepEqual(summary.media, { samples: 120, playedSeconds: 720, frames: 8640, dropped: 120, visibilityStates: ['visible'] })
  assert.equal(summary.power.intervalsWithNoEstimate, 961)
  assert.equal(summary.power.partialIntervals, 0)
  assert.equal(summary.power.estimatedJoules, null)
  assert.equal(summary.power.weightedMeanMilliwatts, null)
})

test('weight by estimated duration, exclude missing estimates, distinguish partial coverage and zero power', () => {
  const { rows, report } = fixture('--minutes=1')
  Object.assign(rows[1], { matchedEnergyProcesses: 10, estimatedMilliwatts: 10 })
  Object.assign(rows[2], { matchedEnergyProcesses: 9, estimatedMilliwatts: 30 })
  const { error, summary } = summarizeSoak(report, encode(rows))
  assert.equal(error, undefined)
  assert.deepEqual(summary.power, {
    weightedMeanMilliwatts: 28, estimatedJoules: 0.028, totalIntervalMs: 60200, estimatedMs: 1000, partialMs: 900,
    intervalsWithNoEstimate: 7, partialIntervals: 1, matchedIntervals: 1, onBatterySamples: 1, thermalStates: ['nominal']
  })
  rows[0].processes = 11
  Object.assign(rows[1], { exitedProcesses: 1, estimatedMilliwatts: 0 })
  rows[2].estimatedMilliwatts = 0
  const { power } = summarizeSoak(report, encode(rows)).summary
  assert.equal(power.partialIntervals, 2)
  assert.equal(power.estimatedJoules, 0)
  assert.equal(power.weightedMeanMilliwatts, 0)
})

test('allow independent rounding and delayed cycles, reject invalid time or sample structure', () => {
  const { rows, report } = fixture('--smoke')
  rows[1].intervalMs++
  rows.at(-1).elapsedMs += 300
  rows.at(-2).elapsedMs += 300
  rows.at(-2).intervalMs += 300
  const { error, summary } = summarizeSoak(report, encode(rows))
  assert.equal(error, undefined)
  assert.equal(summary.cycleMs.median, 12150)
  for (const [index, change, expected] of [
    [1, { intervalMs: 102 }, /intervalMs/], [1, { intervalMs: 0 }, /intervalMs/],
    [1, { timingMs: {} }, /select0/], [1, { cycle: 2 }, /cycle 1 navigation/],
    [3, { phase: 'rendererLoss' }, /simulatedCrash/], [5, { media: null }, /media sample/],
    [5, { intervalMs: 1400, elapsedMs: rows[5].elapsedMs - 100 }, /Media interval/],
    [5, { exitedProcesses: 11 }, /coverage/],
    [6, { estimatedMilliwatts: 0 }, /energy estimate/], [7, { mainPrivateKB: null }, /mainPrivateKB/],
    [8, { intervalMs: 8500, elapsedMs: rows[8].elapsedMs - 100 }, /too early/]
  ]) {
    const changed = rows.with(index, { ...rows[index], ...change })
    assert.match(summarizeSoak(report, encode(changed)).error, expected)
  }
})

test('reject missing, truncated, duplicated or trailing data and keep the valid prefix and launch error', () => {
  const { rows, report } = fixture('--smoke')
  const raw = encode(rows)
  const short = summarizeSoak(report, encode(rows.toSpliced(11, 1)))
  assert.match(short.error, /Sample 12 .*simulatedCrash/)
  assert.equal(short.summary.completedCycles, 1)
  assert.equal(short.summary.memory.afterCollection, null)
  assert.match(summarizeSoak(report, encode(rows.toSpliced(2, 0, rows[1]))).error, /stalledLogin/)
  assert.match(summarizeSoak(report, encode(rows.slice(0, -1))).error, /Missing .*postCollection/)
  assert.match(summarizeSoak(report, raw.slice(0, -1)).error, /Truncated/)
  assert.match(summarizeSoak(report, raw + '{}\n').error, /Unexpected data/)
  assert.match(summarizeSoak(report, 'bad\n').error, /Invalid JSON/)
  assert.match(summarizeSoak(report, '').error, /Missing .*baseline/)
  assert.equal(summarizeSoak({ ...report, error: 'Browser failed' }, '').error, 'Browser failed')
  assert.match(summarizeSoak({ options: report.options }, raw).error, /Incomplete workload/)
  for (const change of [{ actualRendererExits: 1 }, { closedPrivatePages: 1 }, { checks: { allTabsLive: true } }, { checks: { ...report.run.checks, regularStorage: false } }]) {
    assert.match(summarizeSoak({ ...report, run: { ...report.run, ...change } }, raw).error, /Incomplete workload/)
  }
})

test('report retained Incognito pages even when every window closed and all cycles finished', () => {
  const { report, rows } = fixture('--smoke')
  report.run.retainedPrivatePages = 1
  const raw = encode(rows)
  const result = summarizeSoak(report, raw)
  assert.match(result.error, /retained.*Incognito/i)
  assert.equal(result.summary.completedCycles, 2)
  assert.equal(result.run.retainedPrivatePages, 1)
  assert.equal(summarizeSoak({ ...report, error: 'Stopped' }, raw).error, 'Stopped')
})

test('replay a saved directory without modifying files or declaring a preview complete', t => {
  const dir = mkdtempSync(join(tmpdir(), 'openarc-soak-summary-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const { report, rows } = fixture('--smoke', '--renderer-loss')
  const run = (...flags) => spawnSync(process.execPath, [join(import.meta.dirname, 'soak-summary.mjs'), ...flags, dir], { encoding: 'utf8' })
  const log = join(dir, 'samples.jsonl')
  const saved = join(dir, 'summary.json')
  writeFileSync(log, encode(rows.slice(0, 9)))
  const preview = run('--smoke', '--renderer-loss')
  assert.equal(preview.status, 1)
  assert.equal(JSON.parse(preview.stdout).summary.completedCycles, 1)
  const original = JSON.stringify({ ...report, summary: { completedCycles: 0 } })
  writeFileSync(log, encode(rows))
  writeFileSync(saved, original)
  const done = run()
  assert.equal(done.status, 0, done.stderr)
  assert.equal(JSON.parse(done.stdout).summary.completedCycles, 2)
  assert.equal(readFileSync(saved, 'utf8'), original)
  assert.equal(readFileSync(log, 'utf8'), encode(rows))
  assert.equal(run('--smoke').status, 1)
  report.run.retainedPrivatePages = 2
  writeFileSync(saved, JSON.stringify(report))
  const retained = run()
  assert.equal(retained.status, 1)
  assert.match(JSON.parse(retained.stdout).error, /Retained Incognito pages.*2 of 2/)
})

test('retain original launcher options and limits', () => {
  assert.deepEqual(soakOptions(['--smoke']), { smoke: true, cycles: 2, rendererLoss: false })
  assert.deepEqual(soakOptions(['--minutes=720', '--renderer-loss']), { smoke: false, cycles: 720, rendererLoss: true })
  for (const args of [[], ['--smoke', '--minutes=2'], ['--minutes=0'], ['--minutes=721'], ['--minutes=1.5'], ['--other']]) assert.throws(() => soakOptions(args))
})
