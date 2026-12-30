const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { createReadStream } = require('node:fs')
const { lstat, mkdtemp, readFile, readdir, readlink, rmdir } = require('node:fs/promises')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { basename, join } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { checkData } = require('./privacy.cjs')
const { compareZip } = require('./zip-check.cjs')

const builderRequire = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))

// Snapshot the verified bundle before the packager starts making either container.
async function appContents(app) {
  const result = new Map()
  async function collect(path, key) {
    const stat = await lstat(path)
    const mode = stat.mode & 0o777
    if (stat.mode & 0o7000) throw new Error('Unexpected special permissions in the application')
    if (stat.isDirectory()) {
      result.set(key, { type: 'directory', size: 0, mode, digest: '' })
      for (const file of await readdir(path)) await collect(join(path, file), key + '/' + file)
      return
    }
    const hash = createHash('sha256')
    if (stat.isFile()) {
      for await (const chunk of createReadStream(path)) hash.update(chunk)
    } else if (stat.isSymbolicLink()) hash.update(await readlink(path, 'buffer'))
    else throw new Error('Unexpected file type in the application')
    result.set(key, { type: stat.isFile() ? 'file' : 'symlink', size: stat.size, mode, digest: hash.digest('hex') })
  }
  await collect(app, basename(app))
  return result
}

async function compareVolume(root, expected) {
  const entries = ['.DS_Store', '.VolumeIcon.icns', '.background.tiff', 'Applications', 'OpenArc.app']
  if (!isDeepStrictEqual((await readdir(root)).sort(), entries)) throw new Error('Unexpected disk image contents')
  if (await readlink(join(root, 'Applications')) !== '/Applications') throw new Error('Unexpected installation link')
  async function metadata(name) {
    const path = join(root, name)
    const info = await lstat(path)
    if (!info.isFile() || info.size > 4 * 1024 * 1024) throw new Error('Invalid disk image metadata')
    return readFile(path)
  }
  checkData(await metadata('.DS_Store'), 'disk image Finder data')
  const icon = await metadata('.VolumeIcon.icns')
  const background = await metadata('.background.tiff')
  if (!icon.equals(await readFile(join(__dirname, 'icon.icns'))) ||
      !background.equals(await readFile(builderRequire.resolve('dmg-builder/templates/background.tiff')))) {
    throw new Error('Unexpected disk image artwork')
  }
  const actual = await appContents(join(root, 'OpenArc.app'))
  if (!isDeepStrictEqual(actual, expected)) throw new Error('Disk image differs from the verified OpenArc app')
}

// Older macOS versions have only hdiutil. Probe help, never retry an actual failed mount.
function supportsDiskImageAttach(run) {
  try {
    const usage = run('diskutil', ['image', 'attach', '--help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return ['--readOnly', '--nobrowse', '--mountPoint'].every(option => usage.includes(option))
  } catch {
    return false
  }
}

async function compareArchive(path, bytes, expected, run = execFileSync) {
  if (path.endsWith('.zip')) return compareZip(bytes, expected)
  if (!path.endsWith('.dmg')) throw new Error('Unknown release archive')
  const mount = await mkdtemp(join(tmpdir(), 'openarc-volume-'))
  let attached = false
  try {
    if (supportsDiskImageAttach(run)) run('diskutil', ['image', 'attach', '--readOnly', '--nobrowse', '--mountPoint', mount, path])
    else run('hdiutil', ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount, path])
    attached = true
    await compareVolume(mount, expected)
  } finally {
    if (attached) run('diskutil', ['eject', mount])
    await rmdir(mount)
  }
}

module.exports = { appContents, compareVolume, compareArchive }
