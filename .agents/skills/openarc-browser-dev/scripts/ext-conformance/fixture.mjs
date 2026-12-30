// Provision extension fixtures only in directories this helper created.
import { closeSync, cpSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertFreePorts, assertTestProfile, testProcess } from '../test-profile.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const marker = '.oa-extension-fixture'
const chromeName = '/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
const stat = path => lstatSync(path, { throwIfNoEntry: false })
const json = path => JSON.parse(readFileSync(path, 'utf8'))

function extension(kind) {
  if (!['ext', 'ext-mv2', 'ext-active', 'ext-min', 'ext-control'].includes(kind)) throw Error('Unknown conformance extension')
  return join(here, kind)
}

function directory(path) {
  assertTestProfile(path)
  return path
}

function file(root, name) {
  const path = join(directory(root), name)
  const info = stat(path)
  if (info && (!info.isFile() || info.uid !== process.getuid() || info.nlink !== 1)) throw Error('Unsafe fixture file ' + name)
  return path
}

function createProfile(requested) {
  const prefix = directory(join(tmpdir(), 'oa-extension-'))
  const profile = directory(requested || join(mkdtempSync(prefix), 'profile'))
  mkdirSync(profile, { mode: 0o700 })
  return profile
}

export function chromeProfile(requested) {
  const profile = createProfile(requested)
  writeFileSync(join(profile, marker), 'chrome', { flag: 'wx' })
  const downloads = mkdtempSync(join(profile, 'downloads-'))
  mkdirSync(join(profile, 'Default'))
  writeFileSync(join(profile, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: downloads, prompt_for_download: false } }), { flag: 'wx' })
  return profile
}

export function assertChromeHome(home, accountHome) {
  if (!accountHome || home !== accountHome) throw Error('Chrome for Testing requires an unmodified HOME')
}

export function selectFixtureTests(all, { chrome, notifications, filter = '', skip = '' }) {
  const include = new RegExp(filter)
  const exclude = skip && new RegExp(skip)
  const names = []
  const skipped = {}
  for (const name of all) {
    if (!include.test(name) || (exclude && exclude.test(name))) continue
    // Headless Chrome does not have the OpenArc runner's mock notification presenter.
    if (chrome && /^notifications\b/.test(name) && notifications !== '1') {
      skipped[name] = 'Real Chrome notification delivery requires OA_CHROME_NOTIFICATIONS=1'
    } else names.push(name)
  }
  if (!names.length && !Object.keys(skipped).length) throw Error('No extension tests matched the requested filters')
  return { names, skipped }
}

export function chromeBinary(requested) {
  if (!requested) throw Error('Set CFT to the Google Chrome for Testing executable')
  assertChromeHome(process.env.HOME, userInfo().homedir)
  const binary = realpathSync(requested)
  if (!binary.endsWith(chromeName)) throw Error('Choose the Google Chrome for Testing executable')
  return binary
}

// Only the port-based launcher in chrome-truth.sh is attachable. Other Chrome tests use private pipes.
export function chromeDebuggerProfile(command, port, kind) {
  const [binary, ...args] = command.trim().split(' --')
  if (!binary.startsWith('/') || !binary.endsWith(chromeName)) throw Error('Expected Google Chrome for Testing')
  const options = new Map()
  for (const arg of args) {
    const [key, ...value] = arg.split('=')
    if (options.has(key)) throw Error('Duplicate Chrome flag')
    options.set(key, value.join('='))
  }
  if (options.has('type') || options.get('headless') !== 'new' || options.get('use-mock-keychain') !== '' ||
      options.get('password-store') !== 'basic' || options.get('oa-isolated-test') !== '' ||
      options.get('remote-debugging-port') !== String(port) || options.get('load-extension') !== extension(kind)) throw Error('Wrong Chrome fixture or flags')
  const profile = options.get('user-data-dir')
  if (readFileSync(file(profile, marker), 'utf8') !== 'chrome') throw Error('Expected a disposable Chrome profile')
  return profile
}

export function openArcProfile(kind, requested) {
  extension(kind)
  const profile = createProfile(requested)
  writeFileSync(join(profile, marker), kind, { flag: 'wx' })
  // A clean offline browser may not write state until an action is taken. Avoid a
  // real extension download as the trigger for initializing a local extension test.
  writeFileSync(join(profile, 'state.json'), JSON.stringify({
    spaces: [], tabs: {},
    profiles: [{ id: 'default', name: 'Default', partition: 'persist:profile-default' }],
    settings: { defaultExtensionsInstalled: { default: ['ddkjiahejlhfcafbddmgiahcphecmpfh'] }, autoUpdate: false, onboarded: true, littleArcGlobalShortcut: false }
  }), { flag: 'wx' })
  return profile
}

export function requireFixture(profile, kind) {
  extension(kind)
  if (readFileSync(file(profile, marker), 'utf8') !== kind) throw Error('Not an owned ' + kind + ' test profile')
  return profile
}

export async function remoteSessionSignals(profile, id, heard) {
  requireFixture(profile, 'ext-control')
  if (!/^[a-p]{32}$/.test(id)) throw Error('Invalid extension ID')
  const dir = directory(join(profile, 'WebAuthenticationProxyRemoteSessionStateChange'))
  mkdirSync(dir, { recursive: true })
  const handles = new Map()
  const create = name => {
    const path = file(dir, name)
    const handle = { fd: openSync(path, 'wx') }
    handles.set(path, handle)
    handle.created = fstatSync(handle.fd)
    return handle
  }
  const close = handle => {
    const { fd } = handle
    if (fd === undefined) return
    handle.fd = undefined
    closeSync(fd)
  }
  const signal = {}
  try {
    const target = create(id)
    signal.made = await heard()
    writeSync(target.fd, '1')
    // macOS may defer the directory change event until the writer closes.
    close(target)
    signal.touched = await heard()
    create('abcdefghijklmnopabcdefghijklmnop')
    signal.another = await heard()
  } finally {
    for (const [path, handle] of handles) {
      close(handle)
      const { created } = handle
      const current = stat(path)
      if (created && current?.dev === created.dev && current.ino === created.ino) unlinkSync(path)
    }
  }
  signal.removed = await heard()
  return signal
}

export function install(profile, kind) {
  requireFixture(profile, kind)
  const stateFile = file(profile, 'state.json')
  const state = json(stateFile)
  if (!Array.isArray(state.profiles) || !state.profiles.length) throw Error('Missing fixture profiles')
  const seen = new Set()
  const targets = state.profiles.map(({ id }) => {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(id) || seen.has(id.toLowerCase())) throw Error('Invalid fixture profile ID')
    seen.add(id.toLowerCase())
    const root = directory(join(profile, 'Profiles', id))
    const extensions = directory(join(root, 'Extensions'))
    for (const name of ['conformance', 'conformance-second']) file(join(extensions, name), 'manifest.json')
    const worker = directory(join(profile, 'Partitions', 'profile-' + id, 'Service Worker'))
    const versions = file(root, 'extension-versions.json')
    const permissions = file(root, 'extension-permissions.json')
    return { id, extensions, worker, versions, permissions }
  })

  // A cached worker keeps old importScripts, and unrelated extensions affect the counts.
  // Move complete trees aside without following or deleting anything in them.
  const previous = mkdtempSync(join(profile, 'previous-'))
  const move = (path, name) => { if (stat(path)) renameSync(path, join(previous, name)) }
  for (const { id, extensions, worker, versions, permissions } of targets) {
    move(extensions, id + '-extensions')
    move(worker, id + '-worker')
    if (kind === 'ext-active' || kind === 'ext-min') move(permissions, id + '-permissions')
    mkdirSync(extensions, { recursive: true })
    if (!stat(versions)) writeFileSync(versions, '{"versions":{}}', { flag: 'wx' })
    const copy = (name, second) => {
      const destination = join(extensions, name)
      cpSync(extension(kind), destination, { recursive: true, filter: source => {
        if (lstatSync(source).isSymbolicLink()) throw Error('Symlink in extension fixture')
        return true
      } })
      const manifestPath = file(destination, 'manifest.json')
      const manifest = json(manifestPath)
      manifest.version = '1.0.' + (Math.floor(Date.now() / 1000) % 100000000)
      if (second) {
        delete manifest.key
        manifest.name += ' 2'
      }
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
    }
    copy('conformance', false)
    if (kind === 'ext-control') copy('conformance-second', true)
  }

  state.tabs = {}
  state.splits = {}
  state.downloads = []
  if (state.lastSession) state.lastSession.activeTabBySpace = {}
  state.settings = { ...state.settings, downloadPath: mkdtempSync(join(profile, 'downloads-')), onboarded: true }
  writeFileSync(stateFile, JSON.stringify(state))
}

if (process.argv[1] && stat(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , command, kind, path] = process.argv
  if (command === 'chrome-binary') console.log(chromeBinary(kind))
  else if (command === 'chrome') {
    await assertFreePorts(kind)
    console.log(chromeProfile(path))
  } else if (command === 'create') console.log(openArcProfile(kind, path))
  else if (command === 'reuse') console.log(requireFixture(path, kind))
  else if (command === 'install') {
    if (!path || testProcess({ profile: path })) throw Error('Expected a stopped conformance profile')
    install(path, kind)
  } else throw Error('Unknown fixture command')
}
