// Exercise the Vite and packaging hooks against an inert archive. No signing, building or app launch.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { tmpdir } = require('node:os')
const { dirname, join, resolve } = require('node:path')
const { bundleNotices, installNotices } = require('../../../../build/notices.cjs')
const { checkApp } = require('../../../../build/privacy.cjs')
const asar = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))('@electron/asar')
const root = resolve(__dirname, '../../../..')
const scratch = mkdtempSync(join(tmpdir(), 'oa-notices-'))
const contents = join(scratch, 'fixture')
const app = join(scratch, 'OpenArc.app')
const resources = join(app, 'Contents/Resources')
const archive = join(resources, 'app.asar')
const context = { electronPlatformName: 'darwin', appOutDir: scratch, packager: { appInfo: { productFilename: 'OpenArc' } } }

function file(path, text) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
}

function emit(stage, name, packages) {
  const moduleIds = packages.map(pkg => join(realpathSync(join(root, 'node_modules', pkg)), 'index.js'))
  moduleIds.push(join(root, 'src/shared/types.ts'))
  const emitFile = ({ fileName, source }) => {
    assert.ok(!source.includes(root), 'Do not include the developer directory')
    file(join(contents, 'out', stage, fileName), source)
  }
  bundleNotices().generateBundle.call({ emitFile }, {}, {
    entry: { name, type: 'chunk', isEntry: true, moduleIds },
    icon: { type: 'asset' }
  })
}

async function main() {
  mkdirSync(resources, { recursive: true })
  file(join(contents, 'package.json'), readFileSync(join(root, 'package.json')))
  emit('main', 'index', ['http_ece', 'electron-chrome-web-store'])
  emit('renderer', 'index', ['react', '@dnd-kit/core'])
  const updater = join(contents, 'node_modules/electron-updater')
  file(join(updater, 'package.json'), readFileSync(join(root, 'node_modules/electron-updater/package.json')))
  await asar.createPackage(contents, archive)
  assert.throws(() => installNotices(context), /missing license text for electron-updater/)
  file(join(updater, 'LICENSE'), readFileSync(join(root, 'node_modules/electron-updater/LICENSE')))
  await asar.createPackage(contents, archive)
  assert.throws(() => installNotices(context), /missing license manifests for preload/)
  emit('preload', 'tab', ['tldts', 'tldts'])
  file(join(contents, 'out/preload/extension-compat.js'), '')
  await asar.createPackage(contents, archive)
  assert.throws(() => installNotices(context), /Missing preload license manifest/)
  emit('preload', 'extension-compat', ['zustand'])
  await asar.createPackage(contents, archive)
  installNotices(context)
  checkApp(app)
  const verify = () => execFileSync(process.execPath, [join(root, 'build/notices.cjs'), app], { stdio: 'pipe' })
  verify()
  const path = join(resources, 'licenses/THIRD-PARTY-NOTICES.txt')
  const text = readFileSync(path, 'utf8')
  for (const pkg of ['chrome-types', 'electron-updater', 'electron-chrome-extensions', 'electron-chrome-web-store', 'react', '@dnd-kit/core', 'tldts', 'zustand', 'tailwindcss', 'http_ece']) {
    assert.equal(text.split('\n' + pkg + '@').length, 2, pkg)
  }
  assert.match(text, /castLabs GmbH/)
  assert.match(text, /Chromium translation driver\nCopyright 2014 The Chromium Authors/)
  assert.match(text, /Chromium autofill patterns\nCopyright 2025 The Chromium Authors/)
  assert.match(text, /chrome-types@0\.1\.468 \(Apache-2\.0\)\n[^\n]+\nCopyright 2026 Google LLC/)
  for (const name of ['Chromium', 'chrome-types']) {
    const original = readFileSync(join(root, 'build/licenses', name + '.txt'), 'utf8').trimEnd()
    assert.ok(original && text.includes(original), 'Missing full notice for ' + name)
  }
  assert.match(text, /GNU GENERAL PUBLIC LICENSE/)
  assert.doesNotMatch(text, /LICENSE-PATRON/)
  assert.match(readFileSync(join(resources, 'licenses/LICENSE'), 'utf8'), /^MIT License\n/)
  assert.match(readFileSync(join(resources, 'licenses/LICENSE.GPL-3.0.txt'), 'utf8'), /^\s+GNU GENERAL PUBLIC LICENSE\n/)
  assert.ok(!text.includes(root) && !text.includes(scratch))
  file(path, 'missing')
  assert.throws(verify, /Unexpected packaged notice/)
  installNotices(context)
  assert.equal(readFileSync(path, 'utf8'), text)
  console.log('Verified isolated license manifests, packaged dependencies, tampering and missing notices')
}

main().finally(() => rmSync(scratch, { recursive: true, force: true }))
