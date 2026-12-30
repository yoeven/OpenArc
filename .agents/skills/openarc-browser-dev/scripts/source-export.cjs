// Use a disposable, local repository without any personal Git configuration or hooks.
const assert = require('node:assert/strict')
const { execFileSync, spawnSync } = require('node:child_process')
const { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, join } = require('node:path')
const { crc32, deflateSync } = require('node:zlib')
const { buildInputs, sourceArchive } = require('../../../../build/source.cjs')
const { checkApp, checkData } = require('../../../../build/privacy.cjs')
const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { entriesSync, extractSync } = builder('tar')
const asar = builder('@electron/asar')

for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key]
process.env.GIT_CONFIG_GLOBAL = '/dev/null'
process.env.GIT_CONFIG_NOSYSTEM = '1'
delete process.env.OPENARC_RELEASE_REPOSITORY
const manifest = { version: '0.2.0', author: { name: 'OpenArc contributors' }, license: 'GPL-3.0-only' }
const account = ['person', 'unreserved.tld'].join('@')
const github = 'https://github.com/'
const project = 'fixture-distributor/browser'
const personal = github + 'fixture-account/browser'
const rejects = (reason, value) => error => reason.test(error.message) && !error.message.includes(value)

function uint32(number) {
  const word = Buffer.alloc(4)
  word.writeUInt32BE(number)
  return word
}

function pngChunk(type, bytes) {
  const body = Buffer.concat([Buffer.from(type), bytes])
  return Buffer.concat([uint32(bytes.length), body, uint32(crc32(body))])
}

function png(size, ...metadata) {
  const header = Buffer.concat([uint32(size), uint32(size), Buffer.from([8, 6, 0, 0, 0])])
  const pixels = deflateSync(Buffer.alloc((size * 4 + 1) * size))
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header), ...metadata, pngChunk('IDAT', pixels), pngChunk('IEND', Buffer.alloc(0))])
}

function item(type, ...parts) {
  const bytes = Buffer.concat(parts)
  return Buffer.concat([Buffer.from(type), uint32(bytes.length + 8), bytes])
}

const marker = 'fixture-artist'
const master = png(1024)
const large = item('ic10', master)
const set = item('icns', large, item('ic11', png(32)))
const author = png(1024, pngChunk('tEXt', Buffer.from('Author\0' + marker)))
const compressed = pngChunk('zTXt', Buffer.concat([Buffer.from('Author\0\0'), deflateSync(marker)]))
const embedded = item('icns', large, item('ic11', png(32, compressed)))
const artist = Buffer.concat([Buffer.from('4d4d002a000000080001013b0002', 'hex'), uint32(marker.length + 1), uint32(26), uint32(0), Buffer.from(marker + '\0')])
const icons = new Map([['build/icon.png', master], ['build/icon-classic.png', master], ['build/icon.icns', set]])

const directory = mkdtempSync(join(tmpdir(), 'oa-source-export-'))
const root = join(directory, 'repo')
const file = name => join(root, name)
const put = (name, value = 'fixture') => {
  mkdirSync(dirname(file(name)), { recursive: true })
  writeFileSync(file(name), value)
}
const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: root })

try {
  mkdirSync(root)
  git('init', '-q', '--template=')
  put('package.json', JSON.stringify(manifest))
  put('.gitignore', 'release/\nnode_modules/\n.env\n*.p12\n')
  const patch = 'patches/library@1.0.0.patch'
  const definition = 'resources/OpenArc.sdef'
  const shared = ['CHANGELOG.md', 'docs/guide.md', 'docs/development.md', 'docs/web-push.md', 'docs/distribution.md', '.github/workflows/ci.yml', '.agents/skills/openarc-browser-dev/scripts/soak-energy.c', 'deploy/push/README.md', 'deploy/push/render.cjs']
  put(patch, 'From: Fixture <git@example.com>\n')
  put('pnpm-workspace.yaml', 'patchedDependencies:\n  library@1.0.0: ' + patch + '\n')
  for (const name of [...buildInputs, 'LICENSE', 'README.md', ...shared, 'pnpm-lock.yaml', 'electron-builder.yml', 'electron.vite.config.ts',
    'build/privacy.cjs', 'build/source.cjs', 'build/icon-privacy.cjs', 'build/licenses/example.txt', 'build/licenses/README.md', 'src/main/index.ts', 'src/preload/tab.ts', 'src/renderer/index.html',
    'scripts/build-native.sh', 'native/windows.m', 'resources/native/openarc-windows.node', 'src/main/retired.ts']) put(name)
  put(definition, '<dictionary title="OpenArc"/>')
  for (const [name, bytes] of icons) {
    checkData(readFileSync(join(__dirname, '../../../..', name)), name)
    put(name, bytes)
  }
  chmodSync(file('scripts/build-native.sh'), 0o755)
  git('add', '.')
  unlinkSync(file('src/main/retired.ts'))
  put('src/main/index.ts', 'working tree')
  put('src/main/new.ts', 'new file')
  const fixture = '.agents/skills/openarc-browser-dev/scripts/ext-conformance/ext'
  put(fixture + '/page.css')
  for (const name of ['.env', 'test.p12', 'node_modules/private.bin', 'release/profile.txt', fixture + '/_metadata/generated_indexed_rulesets/_ruleset1']) put(name, 'omitted')
  const index = readFileSync(file('.git/index'))

  const first = sourceArchive(root)
  const archive = file(first.name)
  const data = readFileSync(archive)
  const entries = new Map()
  for (const entry of entriesSync(data)) {
    assert.equal(entry.type, 'File')
    assert.match(entry.path, /^OpenArc-0\.2\.0-source\//)
    assert.ok(!entry.uid && !entry.gid && !entry.uname && !entry.gname && !entry.atime && !entry.ctime)
    assert.equal(entry.mtime.getTime(), 0)
    entries.set(entry.path.slice(entry.path.indexOf('/') + 1), { mode: entry.mode, body: entry.text() })
  }
  assert.equal(entries.size, first.files)
  assert.equal(entries.size, 25 + shared.length + buildInputs.length)
  for (const name of ['LICENSE', ...buildInputs, ...shared, patch, 'build/icon-privacy.cjs', ...icons.keys(), 'build/licenses/README.md', 'build/licenses/example.txt', fixture + '/page.css']) assert.ok(entries.has(name))
  assert.ok(![...entries.values()].some(entry => entry.body === 'omitted'))
  assert.equal(entries.get('src/main/index.ts').body, 'working tree')
  assert.equal(entries.get('src/main/new.ts').body, 'new file')
  assert.equal(entries.get('scripts/build-native.sh').mode, 0o755)
  assert.deepEqual(readFileSync(file('.git/index')), index)
  utimesSync(file('src/main/index.ts'), 10000, 10000)
  chmodSync(file('src/main/index.ts'), 0o600)
  assert.deepEqual(sourceArchive(root, true), first)
  extractSync({ input: data, cwd: directory })
  assert.deepEqual(sourceArchive(join(directory, 'OpenArc-0.2.0-source')), first)

  put('src/main/new.ts', 'changed')
  assert.throws(() => sourceArchive(root, true), /differs/)
  assert.throws(() => sourceArchive(root), /differs/)
  assert.deepEqual(readFileSync(archive), data)
  unlinkSync(archive)
  const exporter = 'resources/site-preferences/popup.js'
  for (const name of [patch, definition, exporter, 'build/check-engine.cjs', 'build/mac-sign.cjs', 'build/licenses/chrome-types.txt', 'build/entitlements.cdm.plist', ...icons.keys()]) {
    const bytes = readFileSync(file(name))
    unlinkSync(file(name))
    assert.throws(() => sourceArchive(root), error => error.message === 'Missing required source file ' + name)
    put(name, bytes)
  }
  for (const [name, bytes] of [
    ['build/icon.png', author],
    ['build/icon-classic.png', author],
    ['build/icon.png', png(1024, pngChunk('eXIf', artist))],
    ['build/icon.png', Buffer.concat([master, Buffer.from(marker)])],
    ['build/icon.png', Buffer.concat([master.subarray(0, -12), pngChunk('IDAT', Buffer.from(marker)), master.subarray(-12)])],
    ['build/icon.icns', embedded],
    ['build/icon.icns', item('icns', large, item('info', Buffer.from(marker)))],
    ['build/icon.icns', set.subarray(0, -1)]
  ]) {
    put(name, bytes)
    assert.throws(() => sourceArchive(root), rejects(/icon metadata/, marker))
    put(name, icons.get(name))
  }
  put('build/icon.icns', embedded)
  git('add', 'build/icon.icns')
  put('build/icon.icns', set)
  assert.throws(() => sourceArchive(root), rejects(/icon metadata/, marker))
  git('add', 'build/icon.icns')
  assert.equal(existsSync(archive), false)
  for (const name of ['Passwords.csv', 'passwords.bin', 'openarc-site-appearance (1).json', 'pending-import/manifest.json', 'pending-session-cookies.bin', 'pre-import-20261228-010203-fixture/Partitions/data', 'last-import-backup.json']) {
    put(name)
    assert.throws(() => sourceArchive(root), /sensitive file/)
    unlinkSync(file(name))
  }
  for (const name of ['personal.txt', 'docs/secret-draft.md', 'resources/site-preferences/extra.txt', '.github/workflows/other.yml', 'deploy/push/other.cjs']) {
    put(name)
    assert.throws(() => sourceArchive(root), /unexpected source file/)
    unlinkSync(file(name))
  }
  symlinkSync('index.ts', file('src/main/link.ts'))
  assert.throws(() => sourceArchive(root), /file type|[Ll]ink/)
  unlinkSync(file('src/main/link.ts'))
  linkSync(file('src/main/index.ts'), file('src/main/link.ts'))
  assert.throws(() => sourceArchive(root), /hard links/)
  unlinkSync(file('src/main/link.ts'))
  for (const field of ['funding', 'publisher']) {
    put('package.json', JSON.stringify({ ...manifest, [field]: 'fixture' }))
    assert.throws(() => sourceArchive(root), /anonymous/)
  }
  put('package.json', JSON.stringify(manifest))
  put('build/licenses/example.txt', account + ' ' + personal)
  for (const name of [patch, definition, exporter, ...shared]) {
    put(name, 'From: Fixture <' + account + '>\n')
    assert.throws(() => sourceArchive(root), rejects(/example email/, account))
    const link = name.endsWith('.md') ? github + 'fixture-account/openarc' : personal
    put(name, link)
    assert.throws(() => sourceArchive(root), rejects(/GitHub link/, link))
    put(name, entries.get(name).body)
  }
  for (const url of [github + project, personal, github + 'fixture-account', personal.replace('github.com', 'raw.githubusercontent.com')]) {
    put('src/main/new.ts', url)
    assert.throws(() => sourceArchive(root), rejects(/GitHub link/, url))
  }
  put('src/main/new.ts', account)
  assert.throws(() => sourceArchive(root), rejects(/example email/, account))
  put('src/main/new.ts', ['-----BEGIN', 'PRIVATE KEY-----'].join(' '))
  assert.throws(() => sourceArchive(root), /private key/)
  git('add', 'src/main/new.ts')
  put('src/main/new.ts', 'clean working tree')
  assert.throws(() => sourceArchive(root), /private key/)
  assert.equal(existsSync(archive), false)
  console.log('Source export preserves current files and executable modes, rejects unexpected or linked files and staged credentials, and reproduces exact bytes after extraction.')
} finally {
  rmSync(directory, { recursive: true, force: true })
}

// The names come from this Mac, so each case needs its own process with a synthetic Git identity.
function localNames() {
  const scan = (name, text, env) => {
    const { status, stderr } = spawnSync(process.execPath, ['-e', 'require(process.argv[1]).checkData(Buffer.from(process.argv[3]), process.argv[2])', require.resolve('../../../../build/privacy.cjs'), name, text], {
      encoding: 'utf8',
      env: { ...process.env, OPENARC_PRIVACY_TERMS: '', GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'Sam Fixtürperson', GIT_CONFIG_KEY_1: 'user.email', GIT_CONFIG_VALUE_1: ['1234567+fixture-handle', 'users.noreply.github.com'].join('@'), ...env }
    })
    assert.equal(status !== 0, /Remove a name from this Mac/.test(stderr), stderr)
    return status !== 0
  }
  const homepage = github + 'fixture-handle/browser'
  const target = { OPENARC_RELEASE_REPOSITORY: 'fixture-handle/browser' }
  for (const [found, name, text, env] of [
    [true, 'docs/guide.md', 'Thanks to sam fixtürperson.'],
    [true, 'src/main/index.ts', '// Fixtürperson'],
    [true, 'docs/guide.md', 'Ask Fixture-Handle.'],
    [false, 'docs/guide.md', 'The fixture-handles and other fixture handles.'],
    [false, 'build/licenses/example.txt', 'Sam Fixtürperson'],
    [false, 'Contents/_CodeSignature/CodeResources', 'Sam Fixtürperson'],
    [false, 'out/main/index.js', `const home = "${homepage}"`, target],
    [true, 'out/main/index.js', `const home = "${homepage}" // fixture-handle`, target],
    [true, 'docs/guide.md', homepage, target],
    [false, 'docs/guide.md', 'fixture-handle', { OPENARC_PRIVACY_TERMS: 'none' }],
    [true, 'docs/guide.md', 'Project Codename', { OPENARC_PRIVACY_TERMS: 'other name, codename' }]
  ]) assert.equal(scan(name, text, env), found, name + ' ' + text)
  for (const token of [
    ['sk', 'proj', 'x'.repeat(40)].join('-'), 'GOCSPX' + '-' + 'x'.repeat(28),
    'https://hooks.slack.com/' + ['services', 'T00000000', 'B00000000', 'x'.repeat(24)].join('/'),
    ['eyJ' + 'x'.repeat(20), 'eyJ' + 'x'.repeat(30), 'x'.repeat(43)].join('.')
  ]) assert.throws(() => checkData(Buffer.from(token), 'docs/guide.md'), rejects(/access token/, token))
  console.log('Local names, handles and four more token types are rejected. Licenses, signatures and the release link are allowed.')
}

async function compiledAccounts() {
  const temp = mkdtempSync(join(tmpdir(), 'oa-compiled-accounts-'))
  try {
    const files = join(temp, 'files')
    const fixture = join(temp, 'fixture')
    const archive = join(fixture, 'Contents/Resources/app.asar')
    mkdirSync(dirname(archive), { recursive: true })
    const write = (name, text) => {
      mkdirSync(dirname(join(files, name)), { recursive: true })
      writeFileSync(join(files, name), text)
    }
    const pack = () => asar.createPackageWithOptions(files, archive, { unpack: '*.preload.js' })
    process.env.OPENARC_RELEASE_REPOSITORY = project
    const url = github + project.toUpperCase() + '/issues'
    checkData(Buffer.from(url), 'src/main/index.ts')
    const vendor = readFileSync(require.resolve('electron-chrome-extensions'), 'utf8')
    const license = /Contact [^\s]+@[^\s]+ if you wish to reinstate your license\./.exec(vendor)?.[0]
    assert.ok(license)
    write('package.json', JSON.stringify(manifest))
    write('node_modules/example/package.json', JSON.stringify({ author: account, homepage: personal }))
    write('out/main/openarc-notices-index.json', JSON.stringify([{ text: account + ' ' + personal }]))
    write('out/main/index.js', license + '\n' + url)
    write('out/renderer/index.html', 'reader@example.com')
    const rendererIcon = 'out/renderer/assets/icon-fixture.png'
    const appIcon = join(dirname(archive), 'icon.icns')
    write(rendererIcon, master)
    writeFileSync(appIcon, set)
    await pack()
    checkApp(fixture)
    const dockIcon = join(dirname(archive), 'icon.png')
    writeFileSync(dockIcon, author)
    assert.throws(() => checkApp(fixture), rejects(/icon metadata/, marker))
    writeFileSync(dockIcon, master)
    const definition = join(dirname(archive), 'OpenArc.sdef')
    writeFileSync(definition, account)
    assert.throws(() => checkApp(fixture), rejects(/example email/, account))
    writeFileSync(definition, '<dictionary title="OpenArc"/>')
    writeFileSync(appIcon, embedded)
    assert.throws(() => checkApp(fixture), rejects(/icon metadata/, marker))
    writeFileSync(appIcon, set)
    write(rendererIcon, author)
    await pack()
    assert.throws(() => checkApp(fixture), rejects(/icon metadata/, marker))
    write(rendererIcon, master)
    console.log('Source export requires both icons. Synthetic source, index, ICNS and renderer checks reject identifying metadata.')
    for (const field of ['funding', 'publisher']) {
      write('package.json', JSON.stringify({ ...manifest, [field]: personal }))
      await pack()
      assert.throws(() => checkApp(fixture), rejects(/anonymous/, personal))
    }
    write('package.json', JSON.stringify(manifest))
    // Reference browsers are available only to the source checkout's optional tests.
    for (const file of ['.agents/skills/openarc-browser-dev/scripts/chrome-receiver.mjs', 'out/main/chrome-receiver.mjs']) {
      write(file, 'test launcher')
      await pack()
      assert.throws(() => checkApp(fixture), /test launcher/)
      rmSync(join(files, file))
    }
    for (const [name, value, reason] of [
      ['out/main/index.js', 'process.env.OA_CHROME_NOTIFICATIONS', /test launcher/],
      ['out/preload/tab.js', 'import("./chrome-receiver.mjs")', /test launcher/],
      ['out/main/extension.preload.js', '--chrome-receiver=stable', /test launcher/],
      ['out/main/index.js', license + '\n' + account, /example email/],
      ['out/renderer/assets/page.js', personal, /GitHub link/],
      ['out/renderer/index.html', github + project + '-other', /GitHub link/],
      ['out/preload/tab.js', account, /example email/],
      ['out/main/extension.preload.js', personal, /GitHub link/]
    ]) {
      write(name, value)
      await pack()
      if (name.endsWith('.preload.js')) assert.ok(existsSync(join(archive + '.unpacked', name)))
      assert.throws(() => checkApp(fixture), rejects(reason, value.includes(account) ? account : value))
      write(name, 'clean')
    }
    await pack()
    checkApp(fixture)
    console.log('Synthetic source and ASAR checks reject personal links and emails while preserving the configured project and third-party credits.')
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

localNames()
compiledAccounts().catch(error => {
  console.error(error)
  process.exitCode = 1
})
