const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { compareZip } = require('../../../../build/zip-check.cjs')
const { scripts } = require('../../../../package.json')

async function check(cwd) {
  const root = 'OpenArc.app'
  const contents = root + '/Contents'
  const executable = contents + '/OpenArc'
  const link = contents + '/Current'
  const expected = new Map()
  function add(name, type, bytes = '', permissions = 0o644) {
    const path = join(cwd, name)
    if (type === 'directory') mkdirSync(path)
    if (type === 'symlink') symlinkSync(bytes, path)
    if (type === 'file') writeFileSync(path, bytes, { mode: permissions })
    const mode = lstatSync(path).mode & 0o777
    const digest = type === 'directory' ? '' : createHash('sha256').update(bytes).digest('hex')
    expected.set(name, { type, mode, size: Buffer.byteLength(bytes), digest })
  }
  add(root, 'directory')
  add(contents, 'directory')
  add(executable, 'file', 'test fixture'.repeat(50000), 0o755)
  add(contents + '/A', 'file', 'a', 0o444)
  add(contents + '/B', 'file', 'a', 0o444)
  add(contents + '/空', 'file')
  add(link, 'symlink', 'OpenArc')
  let id = 0
  function archive(options = [], ZIPOPT = '-X', input = '') {
    const name = ++id + '.zip'
    execFileSync('/usr/bin/zip', ['-q', '-r', '-y', '-7', name, root, ...options], { cwd, env: { ZIPOPT }, input })
    return readFileSync(join(cwd, name))
  }
  const data = archive()
  await compareZip(data, expected)
  // Exercise the local package script with only stand-ins for Vite and Builder on PATH.
  assert.equal(scripts.dist, 'electron-vite build && ZIPOPT=-X electron-builder --mac --publish never')
  writeFileSync(join(cwd, 'electron-vite'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(join(cwd, 'electron-builder'), '#!/bin/sh\nexec /usr/bin/zip -q -r -y -7 local.zip OpenArc.app\n', { mode: 0o755 })
  execFileSync('/bin/sh', ['-c', scripts.dist], { cwd, env: { PATH: cwd, ZIPOPT: '-0' } })
  await compareZip(readFileSync(join(cwd, 'local.zip')), expected)
  await compareZip(archive(['-0']), expected)
  await compareZip(archive(['-9']), expected)
  const rejects = (zip, manifest = expected) => assert.rejects(compareZip(zip, manifest), /ZIP/)
  await rejects(archive([], ''))
  await rejects(archive(['-z'], '-X', 'archive comment\n.\n'))
  await rejects(archive(['-c'], '-X', 'entry comment\n'.repeat(expected.size)))
  await rejects(archive(['-x', link]))
  await rejects(Buffer.concat([data, Buffer.from('trailing data')]))
  await rejects(data.subarray(0, -1))
  for (const [name, change] of [
    [executable, { mode: 0o644 }], [executable, { digest: '0'.repeat(64) }],
    [link, { type: 'file' }], [link, { digest: createHash('sha256').update('another').digest('hex') }]
  ]) {
    const manifest = new Map(expected)
    manifest.set(name, { ...expected.get(name), ...change })
    await rejects(data, manifest)
  }
  const duplicate = Buffer.from(data)
  const b = contents + '/B'
  for (const offset of [data.indexOf(b), data.lastIndexOf(b)]) duplicate.write(contents + '/A', offset)
  await rejects(duplicate)
  const central = data.readUInt32LE(data.length - 6)
  for (const offset of [28, 30, central + 30, central + 46]) {
    const bad = Buffer.from(data)
    bad[offset] ^= 1
    await rejects(bad)
  }
  const corrupt = Buffer.from(data)
  corrupt[data.indexOf(executable) + executable.length] |= 6 // Reserved DEFLATE block type
  await rejects(corrupt)
  const badCrc = Buffer.from(data)
  badCrc[data.indexOf(executable) - 30 + 14] ^= 1
  badCrc[data.lastIndexOf(executable) - 46 + 16] ^= 1
  await rejects(badCrc)
  writeFileSync(join(cwd, executable), 'more fixture'.repeat(50000))
  await rejects(archive())
  writeFileSync(join(cwd, executable), 'test fixture'.repeat(50000))
  writeFileSync(join(cwd, root, 'unexpected'), 'extra')
  await rejects(archive())
}

const cwd = mkdtempSync(join(tmpdir(), 'openarc-zip-'))
check(cwd).finally(() => rmSync(cwd, { recursive: true, force: true })).then(() => console.log('Release ZIP checks passed'))
