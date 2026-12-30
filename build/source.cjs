const { createHash } = require('node:crypto')
const { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const { checkSource, checkData } = require('./privacy.cjs')

// Use the builder's locked tar implementation. In-memory entries carry no local owners, xattrs or timestamps.
const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { createSync, WriteEntry } = builder('tar')
const { load } = builder('js-yaml')

const appearanceFiles = ['manifest.json', 'popup.html', 'popup.css', 'popup.js', 'appearance.json', 'appearance.js'].map(name => 'resources/site-preferences/' + name)
const buildInputs = Object.freeze([
  ...appearanceFiles,
  'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json', 'resources/OpenArc.sdef',
  'build/check-engine.cjs', 'build/entitlements.mac.plist', 'build/entitlements.cdm.plist', 'build/mac-sign.cjs',
  'build/vmp-sign.cjs', 'build/vmp-verify.cjs', 'build/push-config.cjs', 'build/notices.cjs', 'build/repository.cjs',
  'BETA.md', 'build/beta.cjs', 'build/release.cjs', 'build/standalone.cjs', 'build/zip-check.cjs', 'build/archive-check.cjs', 'build/publish-release.cjs',
  ...['Chromium', 'GPL-3.0', 'PublicSuffix', 'Unicode', 'chrome-types', 'electron-chrome-web-store', 'http_ece', 'lazy-val'].map(name => 'build/licenses/' + name + '.txt')
])

const files = new Set([
  ...appearanceFiles,
  '.agents/skills/openarc-browser-dev/scripts/soak-energy.c',
  '.github/workflows/ci.yml', '.github/workflows/dmg.yml', '.github/workflows/release.yml', '.gitignore', 'AGENTS.md', 'BETA.md', 'BROWSER_JOURNEYS.md', 'CHANGELOG.md', 'CLAUDE.md', 'LICENSE', 'PERMISSION_COVERAGE.md', 'PRIVACY.md', 'PRODUCTION_REVIEW.md', 'README.md', 'SECURITY.md',
  'docs/banner.png', 'docs/guide.md', 'docs/safe-browsing.md', 'docs/development.md', 'docs/web-push.md', 'docs/distribution.md',
  'deploy/push/README.md', 'deploy/push/render.cjs', 'deploy/push/preflight.cjs',
  'electron-builder.yml', 'electron.vite.config.ts', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'tsconfig.json', 'tsconfig.node.json', 'tsconfig.web.json',
  'build/icon.png', 'build/icon.icns', 'build/dmg-background.tiff', 'build/icon-artwork.md', 'build/entitlements.mac.plist', 'build/entitlements.cdm.plist',
  'native/windows.m', 'reference/design-tokens.md', 'resources/OpenArc.sdef', 'resources/native/openarc-windows.node'
])
const approved = [
  /^build\/[^/]+\.(?:cjs|mjs|ts)$/,
  /^build\/licenses\/[^/]+\.(?:txt|md)$/,
  /^patches\/[^/]+\.patch$/,
  /^scripts\/[^/]+\.(?:sh|swift|mjs)$/,
  /^src\/.+\.(?:ts|tsx|css|html|json|js)$/,
  /^\.agents\/skills\/.+\.(?:md|py|swift|sh|m|cjs|mjs)$/,
  /^\.agents\/skills\/openarc-browser-dev\/scripts\/ext-conformance\/.+\.(?:json|js|html|css|png|txt)$/
]

function sourceFile(root, name, revision) {
  if (!/^[a-zA-Z0-9_@./+-]+$/.test(name) || name.includes('/.') || name.includes('/node_modules/') ||
      (!files.has(name) && !approved.some(pattern => pattern.test(name)))) {
    throw new Error('Review unexpected source file before distribution ' + JSON.stringify(name))
  }
  const path = join(root, name)
  if (realpathSync(path) !== path) throw new Error('Linked source path ' + name)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd, { bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Expected a regular source file without hard links at ' + name)
    const data = readFileSync(fd)
    if (fstatSync(fd, { bigint: true }).ctimeNs !== stat.ctimeNs) throw new Error('Source changed while reading ' + name)
    // Detect edits reverted during compilation. Keep file identities and times out of the archive.
    revision.update(`${stat.dev}/${stat.ino}/${stat.ctimeNs}\n`)
    checkData(data, name)
    return new WriteEntry({ path: name, mode: stat.mode & 0o111n ? 0o755 : 0o644 }, data)
  } finally {
    closeSync(fd)
  }
}

function sourceSnapshot(path) {
  const root = realpathSync(path)
  const names = checkSource(root).sort()
  for (const name of [...buildInputs, 'LICENSE', 'README.md', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'electron-builder.yml', 'electron.vite.config.ts',
    'build/privacy.cjs', 'build/source.cjs', 'build/icon-privacy.cjs', 'build/icon.png', 'build/icon.icns',
    'src/main/index.ts', 'src/preload/tab.ts', 'src/renderer/index.html', 'scripts/build-native.sh', 'native/windows.m', 'resources/native/openarc-windows.node']) {
    if (!names.includes(name)) throw new Error('Missing required source file ' + name)
  }
  const workspace = load(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8'))
  if (!workspace?.patchedDependencies || typeof workspace.patchedDependencies !== 'object' || Array.isArray(workspace.patchedDependencies)) throw new Error('Review workspace patches')
  for (const file of Object.values(workspace.patchedDependencies)) {
    if (typeof file !== 'string' || !/^patches\/[^/]+\.patch$/.test(file)) throw new Error('Review workspace patch path')
    if (!names.includes(file)) throw new Error('Missing required source file ' + file)
  }
  const { version, license } = JSON.parse(readFileSync(join(root, 'package.json')))
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || license !== 'MIT') throw new Error('Review source version and license')
  const prefix = 'OpenArc-' + version + '-source'
  // Chromium generates these indexes from the extension's rules.json.
  const inputs = names.filter(name => !name.startsWith('.agents/skills/openarc-browser-dev/scripts/ext-conformance/ext/_metadata/'))
  const revision = createHash('sha256')
  const entries = inputs.map(name => sourceFile(root, name, revision))
  const data = Buffer.concat([...createSync({ strict: true, portable: true, gzip: true, prefix, mtime: new Date(0) }, entries)])
  return { name: prefix + '.tar.gz', files: entries.length, sha256: createHash('sha256').update(data).digest('hex'), revision: revision.digest('hex'), data }
}

function sourceArchive(path, check = false) {
  const root = realpathSync(path)
  const { name, files, sha256, data } = sourceSnapshot(root)
  const output = join(root, 'release')
  if (!check) mkdirSync(output, { recursive: true })
  if (!lstatSync(output).isDirectory()) throw new Error('Expected a local release directory')
  const file = join(output, name)
  if (check || existsSync(file)) {
    if (!lstatSync(file).isFile() || !readFileSync(file).equals(data)) throw new Error('Source archive differs from the checked tree. Move the old archive aside and export again.')
  } else writeFileSync(file, data, { flag: 'wx' })
  return { name: 'release/' + name, files, sha256 }
}

if (require.main === module) {
  try {
    if (process.argv.length > 3 || (process.argv[2] && process.argv[2] !== '--check')) throw new Error('Usage: node build/source.cjs [--check]')
    const result = sourceArchive(join(__dirname, '..'), process.argv[2] === '--check')
    console.log(result.sha256, result.name, '(' + result.files + ' files)')
  } catch (error) {
    console.error(error.code || error.status ? 'Source archive check failed. Check the release directory, file access and Git.' : error.message)
    process.exitCode = 1
  }
}

module.exports = { buildInputs, sourceArchive, sourceSnapshot }
