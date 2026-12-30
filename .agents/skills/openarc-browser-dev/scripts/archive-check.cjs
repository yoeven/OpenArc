// Exercise the signed-app comparison and volume lifecycle without mounting a disk.
const assert = require('node:assert/strict')
const { copyFile, chmod, mkdir, mkdtemp, rm, symlink, writeFile } = require('node:fs/promises')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { appContents, compareVolume, compareArchive } = require('../../../../build/archive-check.cjs')
const builderRequire = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))

async function check(root) {
  const app = join(root, 'OpenArc.app')
  await mkdir(app)
  const executable = join(app, 'Executable')
  await writeFile(executable, 'first slice')
  await chmod(executable, 0o755)
  await symlink('Executable', join(app, 'Link'))
  const expected = await appContents(app)
  const link = join(root, 'Applications')
  await symlink('/Applications', link)
  const icon = join(root, '.VolumeIcon.icns')
  const finder = join(root, '.DS_Store')
  await copyFile('build/icon.icns', icon)
  await copyFile(builderRequire.resolve('dmg-builder/templates/background.tiff'), join(root, '.background.tiff'))
  await writeFile(finder, 'finder')
  const compare = () => compareVolume(root, expected)
  await compare()
  await writeFile(executable, 'other slice')
  await assert.rejects(compare, /differs/)
  await writeFile(executable, 'first slice')
  await chmod(executable, 0o644)
  await assert.rejects(compare, /differs/)
  await chmod(executable, 0o755)
  const extra = join(root, 'extra')
  await writeFile(extra, 'unreviewed data')
  await assert.rejects(compare, /contents/)
  await rm(extra)
  await rm(link)
  await symlink('/tmp', link)
  await assert.rejects(compare, /installation link/)
  await rm(link)
  await symlink('/Applications', link)
  await writeFile(finder, 'GH_TOKEN=' + 'x'.repeat(24))
  await assert.rejects(compare, /release credential/)
  await writeFile(finder, 'finder')
  await compare()
  await writeFile(icon, 'unexpected')
  await assert.rejects(compare, /artwork/)

  for (const support of ['legacy', 'partial', 'modern']) {
    const probe = () => {
      if (support === 'legacy') throw new Error('unknown command')
      if (support === 'partial') return '--readOnly --mountPoint'
      return '--readOnly --nobrowse --mountPoint'
    }
    const program = support === 'modern' ? 'diskutil' : 'hdiutil'
    const args = support === 'modern' ? ['image', 'attach', '--readOnly', '--nobrowse', '--mountPoint'] : ['attach', '-readonly', '-nobrowse', '-noautoopen', '-mountpoint']
    for (const fail of [false, true]) {
      const calls = []
      let mount
      const run = (tool, options) => {
        calls.push([tool, options])
        if (options.includes('--help')) return probe()
        if (options[0] !== 'eject') {
          mount = options.at(-2)
          if (fail) throw new Error('attach failure')
        }
      }
      await assert.rejects(compareArchive('example.dmg', Buffer.alloc(0), expected, run), fail ? /attach failure/ : /contents/)
      const sequence = [['diskutil', ['image', 'attach', '--help']], [program, [...args, mount, 'example.dmg']]]
      if (!fail) sequence.push(['diskutil', ['eject', mount]])
      assert.deepEqual(calls, sequence)
    }
  }
  console.log('Release disk image comparisons and cleanup passed')
}

mkdtemp(join(tmpdir(), 'oa-archive-')).then(root => check(root).finally(() => rm(root, { recursive: true, force: true })))
