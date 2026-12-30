import { createHash } from 'node:crypto'
import { constants, lstat, mkdir, open, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'

// Identify what the browser actually ran, even in an uncommitted worktree.
export async function journeyBuild(root) {
  const out = join(root, 'out')
  const version = (await readFile(join(root, 'node_modules/electron/dist/version'), 'utf8')).trim()
  if (!/^[\d.]+(?:[+-][a-z\d.]+)*$/i.test(version)) throw Error('Unexpected runtime version')
  const hash = createHash('sha256')
  const files = (await readdir(out, { recursive: true, withFileTypes: true }))
    .filter(file => file.isFile()).map(file => join(file.parentPath, file.name).slice(out.length + 1)).sort()
  if (!files.includes('main/index.js')) throw Error('No browser build')
  for (const name of files) {
    const bytes = await readFile(join(out, name))
    hash.update(JSON.stringify([name, bytes.length])).update(bytes)
  }
  return `Electron ${version}, out ${hash.digest('hex').slice(0, 16)}`
}

export async function recordJourney(root, build, { interrupted, results, remaining }, time = new Date()) {
  const lines = [`## ${time.toISOString()} · ${process.platform} ${process.arch} · ${build}${interrupted ? ' · interrupted' : ''}`]
  // Retain only identifiers from the runner's fixture registry and aggregate counts.
  // Exception details, page text and URL-bearing warnings stay in the disposable output.
  const groups = new Map()
  const add = (status, name, checks) => {
    if (!/^[a-z0-9-]+$/.test(name)) throw Error('Unexpected fixture name')
    if (!groups.has(status)) groups.set(status, [])
    groups.get(status).push(name + (Number.isSafeInteger(checks) ? ` (${checks})` : ''))
  }
  for (const [name, result] of Object.entries(results)) {
    const status = result.error !== undefined ? 'Failed' : result.gaps?.length ? 'Gap' : result.warnings?.length ? 'Warning' : 'Passed'
    add(status, name, result.checks)
  }
  for (const name of remaining) add('Not run', name)
  for (const [status, names] of groups) lines.push(`- **${status}** ${names.sort().join(', ')}`)
  const dir = join(root, 'release')
  await mkdir(dir, { recursive: true })
  if (!(await lstat(dir)).isDirectory()) throw Error('Expected a local release directory')
  const file = await open(join(dir, 'TEST_RUNS.md'), constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1) throw Error('Expected a local log')
    const heading = stat.size ? '' : '# OpenArc local test runs\n\nCounts are named checks. See [verification notes](../BROWSER_JOURNEYS.md#verification-log) for fixes, conditions and limits.\n'
    await file.writeFile(heading + '\n' + lines.join('\n') + '\n')
  } finally {
    await file.close()
  }
}
