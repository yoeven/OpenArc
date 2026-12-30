import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { journeyBuild, recordJourney } from './journey-log.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'oa-run-log-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

test('a different runtime or compiled script changes the build label', async t => {
  const root = await fixture(t)
  const runtime = join(root, 'node_modules/electron/dist')
  const main = join(root, 'out/main')
  await mkdir(runtime, { recursive: true })
  await mkdir(main, { recursive: true })
  await writeFile(join(runtime, 'version'), '45.5.0+wvcus\n')
  await writeFile(join(main, 'index.js'), 'one')
  const first = await journeyBuild(root)
  assert.equal(first, await journeyBuild(root))
  await writeFile(join(main, 'index.js'), 'two')
  const second = await journeyBuild(root)
  assert.notEqual(first, second)
  await writeFile(join(runtime, 'version'), '45.5.1+wvcus')
  assert.notEqual(second, await journeyBuild(root))
})

test('retains separate outcomes and retries without copying diagnostic content', async t => {
  const root = await fixture(t)
  const results = { one: { checks: 2 }, two: { error: 'private' }, three: { warnings: ['private'] }, four: { gaps: ['private'] } }
  await recordJourney(root, 'fixture', { interrupted: true, results, remaining: ['five'] })
  await recordJourney(root, 'retry', { interrupted: false, results: { two: {} }, remaining: [] })
  const log = await readFile(join(root, 'release/TEST_RUNS.md'), 'utf8')
  assert.equal(log.match(/^# /gm).length, 1)
  assert.equal(log.match(/^## /gm).length, 2)
  for (const text of ['interrupted', 'Passed** one (2)', 'Failed** two', 'Warning** three', 'Gap** four', 'Not run** five', 'Passed** two']) assert.ok(log.includes(text))
  assert.doesNotMatch(log, /private/)
})

test('the record never follows a redirected log', async t => {
  const root = await fixture(t)
  const dir = join(root, 'release')
  const target = join(root, 'unrelated')
  await mkdir(dir)
  await writeFile(target, 'unrelated')
  await symlink(target, join(dir, 'TEST_RUNS.md'))
  await assert.rejects(recordJourney(root, 'test', { results: {}, remaining: [] }))
  assert.equal(await readFile(target, 'utf8'), 'unrelated')
})
