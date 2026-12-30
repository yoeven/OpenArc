const { createHash } = require('node:crypto')
const { mkdirSync, readdirSync, readFileSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { dirname, join } = require('node:path')

const root = join(__dirname, '..')
const electron = join(root, 'node_modules/electron')
const read = path => readFileSync(path, 'utf8')
const included = name => read(join(__dirname, 'licenses', name + '.txt'))
const noticeFile = /^(?:licen[sc]e|notice|copyright(?:notice)?|copying)(?:[._-]|$)/i
const byId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0

function notice({ name, version, license, author }, files, load) {
  if (!name || !version) throw Error('Missing package identity for licensing')
  const id = name + '@' + version
  // The two extension libraries are patched. OpenArc uses the GPL option.
  if (name === 'electron-chrome-extensions') return { id, license: 'GPL-3.0', text: load('LICENSE-GPL') }
  let text = files.filter(file => noticeFile.test(file)).sort().map(load).join('\n')
  if (!text && license === 'MIT') {
    if (id === 'http_ece@1.2.3' || id === 'electron-chrome-web-store@0.13.0') text = included(name)
    if (id === 'lazy-val@1.0.5' && author === 'Vladimir Krivosheev') text = included('lazy-val')
  }
  if (!text.trim()) throw Error('Review the missing license text for ' + id)
  return { id, license, text }
}

function packageNotice(dir) {
  const load = file => read(join(dir, file))
  return notice(JSON.parse(load('package.json')), readdirSync(dir), load)
}

// Isolated preloads run one Vite build per entry. A shared output name would
// silently discard all manifests after the first one in electron-vite.
function bundleNotices() {
  return {
    name: 'openarc:bundle-notices',
    apply: 'build',
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter(file => file.type === 'chunk')
      const entry = chunks.find(chunk => chunk.isEntry && !chunk.name.includes('virtual_isolate-entries'))
      if (!entry) return
      const dirs = new Set()
      for (const chunk of chunks) {
        for (const id of chunk.moduleIds) {
          if (id.startsWith('\0')) continue
          const match = /^(.+\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id)
          if (match) dirs.add(match[1])
        }
      }
      const packages = [...dirs].map(packageNotice).sort(byId)
      this.emitFile({ type: 'asset', fileName: 'openarc-notices-' + entry.name + '.json', source: JSON.stringify(packages) })
    }
  }
}

function inventory(archive) {
  const asar = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))('@electron/asar')
  const entries = new Map()
  const add = record => {
    if (!record?.id || typeof record.text !== 'string' || !record.text.trim()) throw Error('Incomplete bundled license record')
    const prior = entries.get(record.id)
    if (prior && prior.text !== record.text) throw Error('Conflicting notices for ' + record.id)
    entries.set(record.id, record)
  }
  const stages = new Set(['main', 'renderer', 'preload'])
  asar.uncache(archive)
  try {
    const files = asar.listPackage(archive).map(file => file.replace(/^\//, ''))
    const content = file => asar.extractFile(archive, file).toString('utf8')
    for (const file of files) {
      const preload = /^out\/preload\/([^/]+)\.js$/.exec(file)
      if (preload && !files.includes('out/preload/openarc-notices-' + preload[1] + '.json')) throw Error('Missing preload license manifest for ' + file)
      const manifest = /^out\/(main|renderer|preload)\/openarc-notices-[^/]+\.json$/.exec(file)
      if (manifest) {
        stages.delete(manifest[1])
        for (const record of JSON.parse(content(file))) add(record)
      }
      if (!/^(?:node_modules\/(?:@[^/]+\/)?[^/]+\/)+package\.json$/.test(file)) continue
      const path = dirname(file) + '/'
      const names = files.filter(child => child.startsWith(path)).map(child => child.slice(path.length)).filter(name => !name.includes('/'))
      add(notice(JSON.parse(content(file)), names, name => content(path + name)))
    }
  } finally {
    asar.uncache(archive)
  }
  if (stages.size) throw Error('Rebuild missing license manifests for ' + [...stages].join(', '))
  // Vite does not count copied preloads or Tailwind's generated CSS as modules.
  for (const name of ['electron-chrome-extensions', 'electron-chrome-web-store', 'tailwindcss']) {
    add(packageNotice(join(root, 'node_modules', name)))
  }
  // The viewer loads the prebuilt UMD bundle on demand, outside Vite's module graph.
  const pdf = createRequire(require.resolve('pdf-lib/package.json'))
  add(packageNotice(dirname(pdf.resolve('pdf-lib/package.json'))))
  for (const name of Object.keys(pdf('./package.json').dependencies)) {
    const dir = dirname(pdf.resolve(name === 'tslib' ? name : name + '/package.json'))
    add(packageNotice(dir))
  }
  return [...entries.values()].sort(byId)
}

function notices(resources) {
  const gpl = included('GPL-3.0')
  if (createHash('sha256').update(gpl).digest('hex') !== '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986') throw Error('Expected the unmodified GPLv3 text')
  const version = read(join(electron, 'dist/version')).trim()
  const pinned = require('../package.json').devDependencies.electron
  if ('github:castlabs/electron-releases#v' + version !== pinned) throw Error('Runtime licenses do not match the pinned castLabs Electron')
  const packages = inventory(join(resources, 'app.asar'))
  const sections = [
    'OpenArc is open source under the MIT License. See LICENSE.\nThis build includes electron-chrome-extensions, so it is distributed under the GNU General Public License version 3. See LICENSE.GPL-3.0.txt.\nThe two electron-chrome libraries include OpenArc modifications in the source tree’s patches directory.',
    'castLabs Electron ' + version + '\nhttps://github.com/castlabs/electron-releases\n\n' + read(join(electron, 'LICENSE')),
    'Electron and Chromium dependencies\nSee LICENSE.electron.txt and LICENSES.chromium.html.',
    'Chromium translation driver\nCopyright 2014 The Chromium Authors\n\nChromium autofill patterns\nCopyright 2025 The Chromium Authors\n\n' + included('Chromium'),
    included('chrome-types'),
    'Public Suffix List data in tldts\nhttps://publicsuffix.org/list/\n\n' + included('PublicSuffix'),
    'Unicode emoji data\nhttps://unicode.org/emoji/\n\n' + included('Unicode'),
    ...packages.map(({ id, license, text }) => id + (license ? ' (' + license + ')' : '') + '\n\n' + text)
  ]
  return {
    LICENSE: read(join(root, 'LICENSE')),
    'LICENSE.GPL-3.0.txt': gpl,
    'LICENSE.electron.txt': read(join(electron, 'dist/LICENSE')),
    'LICENSES.chromium.html': read(join(electron, 'dist/LICENSES.chromium.html')),
    'THIRD-PARTY-NOTICES.txt': sections.map(text => text.trimEnd()).join('\n\n' + '-'.repeat(72) + '\n\n') + '\n'
  }
}

function installNotices(context) {
  if (context.electronPlatformName !== 'darwin') return
  const resources = join(context.appOutDir, context.packager.appInfo.productFilename + '.app', 'Contents/Resources')
  const output = notices(resources)
  mkdirSync(join(resources, 'licenses'), { recursive: true })
  for (const [file, text] of Object.entries(output)) writeFileSync(join(resources, 'licenses', file), text)
}

if (require.main === module) {
  if (process.argv.length !== 3) throw Error('Usage: node build/notices.cjs path/to/OpenArc.app')
  const resources = join(process.argv[2], 'Contents/Resources')
  for (const [file, text] of Object.entries(notices(resources))) {
    if (read(join(resources, 'licenses', file)) !== text) throw Error('Unexpected packaged notice ' + file)
  }
  console.log('Verified OpenArc, runtime and package notices')
}

module.exports = { bundleNotices, installNotices }
