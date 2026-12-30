// macOS. The published install command with a synthetic release and app. curl and open are replaced, and nothing leaves the temporary folder.
const assert = require('node:assert/strict')
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { join } = require('node:path')
const script = fs.readFileSync('scripts/install.sh', 'utf8')
const project = script.match(/^project=(https:\/\/github\.com\/([\w-]+\/[\w.-]+))$/m)
const readme = fs.readFileSync('README.md', 'utf8')
assert.ok(readme.includes(`curl -fsSL https://raw.githubusercontent.com/${project[2]}/main/scripts/install.sh | bash`), 'README and the script name the same repository')

const root = fs.realpathSync(fs.mkdtempSync(join(require('node:os').tmpdir(), 'oa-install-')))
const [bin, web, apps, scratch] = ['bin', 'web', 'Apps folder', 'tmp'].map(name => join(root, name))
const app = join(apps, 'OpenArc.app')
const run = (command, ...args) => execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
const arch = spawnSync('sysctl', ['-in', 'hw.optional.arm64'], { encoding: 'utf8' }).stdout.trim() === '1' ? 'Apple-Silicon' : 'Intel'
const tool = (name, text) => fs.writeFileSync(join(bin, name), '#!/bin/bash\n' + text, { mode: 0o755 })
const release = (version, { sum } = {}) => {
  const source = join(root, 'source')
  const macos = join(source, 'OpenArc.app/Contents/MacOS')
  fs.rmSync(source, { recursive: true, force: true })
  fs.mkdirSync(macos, { recursive: true })
  fs.copyFileSync('/bin/sleep', join(macos, 'OpenArc'))
  fs.writeFileSync(join(source, 'OpenArc.app/Contents/Info.plist'), `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>OpenArc</string><key>CFBundleIdentifier</key><string>test.openarc.install</string><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`)
  run('codesign', '--force', '--sign', '-', join(source, 'OpenArc.app'))
  const name = `OpenArc-${version}-${arch}.dmg`
  const dir = join(web, 'v' + version)
  fs.mkdirSync(dir, { recursive: true })
  run('hdiutil', 'create', '-quiet', '-ov', '-fs', 'HFS+', '-srcfolder', source, join(dir, name))
  fs.writeFileSync(join(dir, 'SHA256SUMS.txt'), `${'0'.repeat(64)}  Other.dmg\n${sum ?? createHash('sha256').update(fs.readFileSync(join(dir, name))).digest('hex')}  ${name}\n`)
}
const list = (...tags) => fs.writeFileSync(join(web, 'releases'), JSON.stringify(tags.map(tag_name => ({ tag_name, prerelease: true, body: '"tag_name": "v99.0.0"' })), null, 2))
const install = () => spawnSync('bash', [], { input: script, encoding: 'utf8', env: { PATH: bin + ':/usr/bin:/bin:/usr/sbin:/sbin', HOME: join(root, 'home'), TMPDIR: scratch, OPENARC_INSTALL_DIR: apps } })
const version = () => run('plutil', '-extract', 'CFBundleShortVersionString', 'raw', join(app, 'Contents/Info.plist')).trim()
const opened = () => fs.existsSync(join(root, 'opened'))
const clean = message => {
  assert.deepEqual(fs.readdirSync(apps).filter(name => name !== 'OpenArc.app'), [], message)
  assert.deepEqual(fs.readdirSync(scratch), [], message)
  assert.ok(!run('mount').includes(root), message)
}
const refused = (pattern, before) => {
  fs.rmSync(join(root, 'opened'), { force: true })
  const result = install()
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, pattern)
  assert.equal(fs.existsSync(app) ? version() : null, before)
  assert.ok(!opened())
  clean(String(pattern))
}
let open
try {
  for (const dir of [bin, web, scratch, join(root, 'home')]) fs.mkdirSync(dir)
  tool('open', `printf '%s' "$1" > '${root}/opened'\n`)
  tool('curl', `out=; url=
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift;; https:*) url=$1;; esac; shift; done
case "$url" in
  '${project[1].replace('github.com', 'api.github.com/repos')}/releases?per_page=20') file='${web}/releases';;
  '${project[1]}/releases/download/'*) file='${web}/'"\${url#'${project[1]}/releases/download/'}";;
  *) exit 6;;
esac
[ -f "$file" ] || exit 22
cp "$file" "$out"
`)
  refused(/couldn't be read/, null)
  list()
  refused(/No OpenArc release/, null)
  release('0.9.0')
  release('0.10.0')
  list('v0.9.0', 'v0.10.0', 'v0.11.0-beta.1')
  const first = install()
  assert.equal(first.status, 0, first.stderr)
  assert.equal(version(), '0.10.0', 'Newest by number, including pre-releases')
  assert.equal(fs.readFileSync(join(root, 'opened'), 'utf8'), app)
  assert.ok(!run('xattr', '-r', app).includes('com.apple.quarantine'))
  run('codesign', '--verify', '--deep', '--strict', app)
  clean('install')

  fs.writeFileSync(join(app, 'Contents/stale'), '')
  release('0.12.0', { sum: 'f'.repeat(64) })
  list('v0.12.0')
  refused(/match its checksum/, '0.10.0')
  list('v0.13.0')
  refused(/no checksums/, '0.10.0')
  release('0.14.0')
  list('v0.14.0')
  open = spawn(join(app, 'Contents/MacOS/OpenArc'), ['60'], { stdio: 'ignore' })
  refused(/Quit OpenArc first/, '0.10.0')
  open.kill()
  spawnSync('sleep', ['0.3'])
  // The old app returns if the new one cannot take its place.
  tool('mv', `case "$1" in *OpenArc-new*) exit 1;; esac\nexec /bin/mv "$@"\n`)
  refused(/back in place/, '0.10.0')
  fs.rmSync(join(bin, 'mv'))
  const update = install()
  assert.equal(update.status, 0, update.stderr)
  assert.equal(version(), '0.14.0')
  assert.ok(!fs.existsSync(join(app, 'Contents/stale')), 'An update leaves no old files')
  clean('update')
  const cut = spawnSync('/bin/bash', [], { input: script.slice(0, script.lastIndexOf('open "$app"')), encoding: 'utf8', env: { PATH: '/nonexistent' } })
  assert.notEqual(cut.status, 0)
  assert.equal(cut.stdout, '', 'A partial download runs nothing')
  console.log('Passed install, update, checksums, missing releases, an open app, rollback, partial downloads and cleanup')
} finally {
  open?.kill()
  fs.rmSync(root, { recursive: true, force: true })
}
