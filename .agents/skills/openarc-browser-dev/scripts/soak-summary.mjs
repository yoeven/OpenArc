// Read-only replay: node soak-summary.mjs [--minutes=120 --renderer-loss] <soak directory>
// Supply the original flags to preview an unfinished run. Only a complete report succeeds.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

export function soakOptions(args) {
  const { values } = parseArgs({ args, options: { smoke: { type: 'boolean' }, minutes: { type: 'string' }, 'renderer-loss': { type: 'boolean' } } })
  const smoke = !!values.smoke
  if (smoke === (values.minutes !== undefined) || (!smoke && (!/^[1-9]\d*$/.test(values.minutes) || Number(values.minutes) > 720))) {
    throw Error('Specify --smoke or --minutes=1 through --minutes=720, optionally with --renderer-loss')
  }
  return { smoke, cycles: smoke ? 2 : Number(values.minutes), rendererLoss: !!values['renderer-loss'] }
}

const memoryFields = ['mainPrivateKB', 'mainHeapKB', 'workingSetKB', 'renderers', 'views']
const crashTimes = ['cardMs', 'switchMs', 'reloadMs']
const timingFields = {
  navigation: ['select0', 'navigateAndBack0', 'select1', 'navigateAndBack1', 'select2', 'navigateAndBack2'],
  stalledLogin: ['switchMs'], rendererLoss: crashTimes, simulatedCrash: crashTimes,
  media: ['shellMs', 'shellAndPageMs'], incognito: ['openMs', 'closeMs']
}

function* sequence({ cycles, rendererLoss }) {
  yield [0, 'baseline']
  for (let cycle = 1; cycle <= cycles; cycle++) {
    const crash = rendererLoss && cycle === 1 ? 'rendererLoss' : 'simulatedCrash'
    for (const phase of ['navigation', 'stalledLogin', crash, 'mediaStart', 'media', 'beforePrivate', 'incognito', 'settled']) yield [cycle, phase]
  }
  yield [cycles, 'postCollection']
}

const count = value => Number.isSafeInteger(value) && value >= 0
const measurement = value => Number.isFinite(value) && value >= 0

export function completeWorkload(run, { cycles, rendererLoss }) {
  const checks = ['regularStorage', 'navigateAndBack', 'pausedLoginDraft', 'crashRecovery', 'mediaPlayback', 'privateGroups', 'allTabsLive']
  return run?.cycles === cycles && run.actualRendererExits === Number(rendererLoss) && run.simulatedCrashes === cycles - Number(rendererLoss) &&
    run.closedPrivatePages === cycles && count(run.retainedPrivatePages) && run.retainedPrivatePages <= cycles &&
    run.profiles === 3 && run.regularTabs === 18 && measurement(run.elapsedMs) && run.elapsedMs > 0 &&
    checks.every(key => run.checks?.[key] === true) && Object.values(run.checks).every(ok => ok === true)
}

function checkSample(row, previous, cycle, phase) {
  assert(row?.cycle === cycle && row.phase === phase, 'Expected cycle ' + cycle + ' ' + phase)
  for (const key of [...memoryFields, 'elapsedMs', 'processes', 'matchedEnergyProcesses', 'exitedProcesses']) assert(count(row[key]), 'Invalid ' + key)
  assert(row.processes > 0 && row.matchedEnergyProcesses <= row.processes && row.renderers <= row.processes, 'Invalid process counts')
  assert(typeof row.onBattery === 'boolean' && typeof row.thermal === 'string', 'Missing power state')
  assert(row.timingMs && typeof row.timingMs === 'object' && !Array.isArray(row.timingMs), 'Missing timings')
  for (const key of timingFields[phase] ?? []) assert(measurement(row.timingMs[key]), 'Invalid timing ' + key)
  if (phase === 'media') {
    const media = row.media
    assert(measurement(media?.playedSeconds) && media.playedSeconds > 0 && count(media.frames) && media.frames > 0 &&
      count(media.dropped) && media.dropped <= media.frames && typeof media.visibility === 'string', 'Invalid media sample')
  }
  if (!previous) {
    assert(row.intervalMs === null && row.cpuPercent === null && row.wakeupsPerSecond === null &&
      row.estimatedMilliwatts === null && !row.matchedEnergyProcesses && !row.exitedProcesses, 'Invalid baseline')
    return
  }
  // Elapsed times and the interval between them are rounded independently to milliseconds.
  const gap = row.elapsedMs - previous.elapsedMs
  assert(count(row.intervalMs) && row.intervalMs > 0 && gap > 0 && Math.abs(gap - row.intervalMs) <= 1, 'Invalid intervalMs')
  assert(row.matchedEnergyProcesses + row.exitedProcesses <= previous.processes, 'Invalid process coverage')
  assert(measurement(row.cpuPercent) && measurement(row.wakeupsPerSecond), 'Invalid CPU or wakeup rate')
  assert(row.matchedEnergyProcesses ? measurement(row.estimatedMilliwatts) : row.estimatedMilliwatts === null, 'Invalid energy estimate')
}

function stats(samples) {
  const values = samples.filter(Number.isFinite).sort((a, b) => a - b)
  const n = values.length
  if (!n) return null
  const median = (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2
  return { n, median, p95: values[Math.ceil(0.95 * n) - 1], max: values.at(-1) }
}

function summarize(rows) {
  const intervals = rows.slice(1)
  const settled = intervals.filter(row => row.phase === 'settled')
  const delta = (first, last) => Object.fromEntries(memoryFields.map(field => [field, last[field] - first[field]]))
  const phases = {}
  for (const phase of new Set(intervals.map(row => row.phase))) {
    const group = intervals.filter(row => row.phase === phase)
    phases[phase] = {
      intervalMs: stats(group.map(row => row.intervalMs)),
      cpuPercent: stats(group.map(row => row.cpuPercent)),
      wakeupsPerSecond: stats(group.map(row => row.wakeupsPerSecond)),
      estimatedMilliwatts: stats(group.map(row => row.estimatedMilliwatts)),
      timingMs: Object.fromEntries((timingFields[phase] ?? []).map(key => [key, stats(group.map(row => row.timingMs[key]))]))
    }
  }
  const media = intervals.filter(row => row.phase === 'media').map(row => row.media)
  const estimated = intervals.filter(row => row.estimatedMilliwatts !== null)
  const partial = estimated.filter(row => row.matchedEnergyProcesses !== row.processes || row.exitedProcesses)
  const sum = (group, key) => group.reduce((total, row) => total + row[key], 0)
  const estimatedMs = sum(estimated, 'intervalMs')
  // mW × ms = µJ. A matched pair of endpoints cannot account for processes entirely between them.
  const microjoules = estimated.reduce((total, row) => total + row.estimatedMilliwatts * row.intervalMs, 0)
  return {
    samples: rows.length, completedCycles: settled.length,
    baselineToLastSampleMs: rows.length ? rows.at(-1).elapsedMs - rows[0].elapsedMs : null,
    cycleMs: stats(settled.map((row, i) => row.elapsedMs - (settled[i - 1] ?? rows[0]).elapsedMs)),
    phases,
    media: {
      samples: media.length, playedSeconds: +sum(media, 'playedSeconds').toFixed(3),
      frames: sum(media, 'frames'), dropped: sum(media, 'dropped'), visibilityStates: [...new Set(media.map(row => row.visibility))]
    },
    memory: {
      mainPrivateKB: stats(settled.map(row => row.mainPrivateKB)),
      fromBaseline: settled.length ? delta(rows[0], settled.at(-1)) : null,
      afterCollection: rows.at(-1)?.phase === 'postCollection' ? delta(rows[0], rows.at(-1)) : null,
      afterFirstCycle: settled.length > 1 ? delta(settled[0], settled.at(-1)) : null
    },
    power: {
      weightedMeanMilliwatts: estimatedMs ? microjoules / estimatedMs : null,
      estimatedJoules: estimatedMs ? microjoules / 1e6 : null,
      totalIntervalMs: sum(intervals, 'intervalMs'), estimatedMs, partialMs: sum(partial, 'intervalMs'),
      intervalsWithNoEstimate: intervals.length - estimated.length,
      partialIntervals: partial.length, matchedIntervals: estimated.length - partial.length,
      onBatterySamples: rows.filter(row => row.onBattery).length,
      thermalStates: [...new Set(rows.map(row => row.thermal))]
    }
  }
}

export function summarizeSoak(report, raw) {
  const { options, run } = report
  const rows = []
  let error = report.error || undefined
  try {
    assert(typeof options?.smoke === 'boolean' && typeof options.rendererLoss === 'boolean' &&
      count(options.cycles) && options.cycles >= 1 && options.cycles <= 720 && (!options.smoke || options.cycles === 2), 'Invalid soak options')
    const lines = raw.split('\n')
    const fragment = lines.pop()
    let cycleStart
    for (const [cycle, phase] of sequence(options)) {
      if (rows.length >= lines.length) throw Error((fragment ? 'Truncated' : 'Missing') + ' cycle ' + cycle + ' ' + phase)
      const row = JSON.parse(lines[rows.length])
      checkSample(row, rows.at(-1), cycle, phase)
      if (phase === 'media') assert(row.intervalMs >= (options.smoke ? 1500 : 6000) - 1, 'Media interval too short')
      if (phase === 'settled') assert(row.elapsedMs - cycleStart >= (options.smoke ? 12000 : 60000) - 1, 'Cycle finished too early')
      if (phase === 'baseline' || phase === 'settled') cycleStart = row.elapsedMs
      rows.push(row)
    }
    assert(!fragment && rows.length === lines.length, 'Unexpected data after postCollection')
  } catch (failure) {
    error ??= 'Sample ' + (rows.length + 1) + ' — ' + (failure instanceof SyntaxError ? 'Invalid JSON' : failure.message)
  }
  if (!error && !completeWorkload(run, options)) error = 'Incomplete workload'
  if (!error && run.retainedPrivatePages) error = 'Retained Incognito pages after garbage collection (' + run.retainedPrivatePages + ' of ' + run.closedPrivatePages + ')'
  return { ...report, summary: summarize(rows), ...(error ? { error } : {}) }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const dir = args.pop()
  if (!dir || dir.startsWith('--')) throw Error('Expected the soak directory as the last argument')
  const options = args.length ? soakOptions(args) : undefined
  const saved = await readFile(join(dir, 'summary.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT' || !options) throw error
  })
  const report = saved === undefined ? { options } : JSON.parse(saved)
  if (options) assert.deepEqual(report.options, options, 'Requested flags differ from the saved options')
  const result = summarizeSoak(report, await readFile(join(dir, 'samples.jsonl'), 'utf8'))
  console.log(JSON.stringify(result, null, 2))
  if (result.error) process.exitCode = 1
}
