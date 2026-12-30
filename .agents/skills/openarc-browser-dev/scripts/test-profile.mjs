// A mock encryption key must only ever touch a disposable browser profile.
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { userInfo } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'

const tempRoots = new Set(['/tmp', realpathSync('/tmp')])
if (process.platform === 'darwin') {
  const root = execFileSync('/usr/bin/getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()
  if (root && root !== '/') {
    tempRoots.add(resolve(root))
    tempRoots.add(realpathSync(root))
  }
}

const stateFiles = ['state.json', 'state.json.bak.tmp', 'state.json.bak']
const historyFiles = ['history.sqlite', 'history.sqlite-wal', 'history.sqlite-shm', 'history.sqlite-journal']
const protectedEntries = [
  'home', 'home/Downloads', 'home/Library', 'home/Library/Application Support', 'NativeMessagingHosts', 'WebAuthenticationProxyRemoteSessionStateChange',
  'Partitions', 'Default', 'Default/Preferences', 'Local State',
  'state.json', 'state.json.tmp', 'state.json.sync.tmp', 'state.json.bak', 'state.json.bak.tmp',
  'autofill.json', 'autofill.json.tmp', 'passkeys.json', 'passkeys.json.tmp', ...historyFiles
]

export function assertTestProfile(profile) {
  if (!profile || !isAbsolute(profile) || resolve(profile) !== profile || /[\r\n\0]| --/.test(profile)) throw Error('Use an absolute disposable profile path')
  const root = [...tempRoots].find(dir => profile.startsWith(dir + sep))
  if (!root) throw Error('Use a fresh profile under the system temporary directory')
  let current = root
  const stat = path => lstatSync(path, { throwIfNoEntry: false })
  for (const name of profile.slice(root.length + 1).split(sep)) {
    current = join(current, name)
    const entry = stat(current)
    if (entry && (!entry.isDirectory() || entry.uid !== process.getuid())) throw Error('Test paths must be owned directories without symlinks')
  }
  // A checkout can itself live under /tmp, including a read-only snapshot for a parallel run.
  if (stat(profile)) {
    const canonical = realpathSync(profile)
    const cwd = process.cwd()
    if (canonical === cwd || cwd.startsWith(canonical + sep) || stat(join(profile, '.git')) || stat(join(profile, 'package.json'))) throw Error('Refusing to use a project directory as a browser profile')
  }
  // A save links state.json to its own backup for a moment. Any other hard link reaches outside the profile.
  const ownBackup = name => {
    if (!stateFiles.includes(name)) return false
    for (let i = 0; i < 50; i++) {
      const entry = stat(join(profile, name))
      if (!entry || entry.nlink <= 1) return true
      const links = stateFiles.filter(file => {
        const other = stat(join(profile, file))
        return other?.ino === entry.ino && other.dev === entry.dev
      })
      if (links.length >= entry.nlink) return true
    }
    return false
  }
  const check = name => {
    const entry = stat(join(profile, name))
    if (entry && (entry.isSymbolicLink() || entry.uid !== process.getuid() || (entry.isFile() && entry.nlink > 1 && !ownBackup(name)))) throw Error('Unsafe entry in test profile: ' + name)
    return entry
  }
  for (const name of protectedEntries) check(name)
  // Default history lives at the root. Each additional profile has its own SQLite files.
  if (check('Profiles')?.isDirectory()) {
    for (const id of readdirSync(join(profile, 'Profiles'))) {
      const path = join('Profiles', id)
      if (check(path)?.isDirectory()) for (const name of historyFiles) check(join(path, name))
    }
  }
}

// Validate before Launch Services sees any arguments. Only the fixed development target omits a bundle.
export function assertTestLaunch(requested) {
  if (process.env.HOME !== userInfo().homedir) throw Error('Browser tests require the account’s unmodified HOME')
  if (requested === undefined) return
  if (!requested) throw Error('Specify a packaged OpenArc.app')
  const bundle = realpathSync(requested)
  if (!bundle.endsWith('.app') || /[\r\n]| --/.test(bundle)) throw Error('Expected a packaged OpenArc.app')
  const plist = join(bundle, 'Contents', 'Info.plist')
  const binary = join(bundle, 'Contents', 'MacOS', 'OpenArc')
  const field = key => execFileSync('/usr/bin/plutil', ['-extract', key, 'raw', plist], { encoding: 'utf8' }).trim()
  if (realpathSync(plist) !== plist || field('CFBundleIdentifier') !== 'com.openarc.browser' || field('CFBundleExecutable') !== 'OpenArc') throw Error('Wrong OpenArc bundle identity')
  const info = lstatSync(binary)
  if (!info.isFile() || !(info.mode & 0o111) || realpathSync(binary) !== binary) throw Error('Missing packaged OpenArc executable')
  return bundle
}

const validPort = port => /^[1-9]\d{3,4}$/.test(String(port)) && Number(port) > 1024 && Number(port) < 65536

export async function assertFreePorts(...ports) {
  if (ports.some(port => !validPort(port)) || new Set(ports.map(Number)).size !== ports.length) throw Error('Choose distinct unused test ports')
  for (const port of ports) {
    const server = createServer()
    await new Promise((ok, fail) => server.once('error', fail).listen(Number(port), '127.0.0.1', ok))
    await new Promise(resolve => server.close(resolve))
  }
}

class DebuggerPending extends Error {}
class DiscoveryTimeout extends Error {}

// Recheck ownership before talking to a debugger. Another process may have bound the port after the availability check.
export function assertPortOwner(pid, port) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || !validPort(port)) throw Error('Invalid test process or port')
  let owners
  try {
    owners = execFileSync('/usr/sbin/lsof', ['-nP', '-t', '-iTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (err) {
    if (err.status === 1 && !err.stderr?.trim() && !err.stdout?.trim()) throw new DebuggerPending('No debugger listening on port ' + port)
    throw err
  }
  if (owners.trim() !== String(pid)) throw Error('Debugger belongs to a different process')
}

if (import.meta.main) {
  const [, , profile, bundle, port] = process.argv
  assertTestProfile(profile)
  if (bundle !== undefined) {
    const checked = assertTestLaunch(bundle)
    await assertFreePorts(port)
    console.log(checked)
  }
}

// Stops use the profile. Debugger clients additionally require the listener to belong to this process.
export function testProcess({ profile, cdp, inspect }) {
  if (profile !== undefined) assertTestProfile(profile)
  if ([cdp, inspect].some(p => p !== undefined && !validPort(p))) throw Error('Invalid port')
  if (!profile && !cdp && !inspect) throw Error('Missing test target')
  const lines = execFileSync('/bin/ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n')
  const matches = []
  for (const line of lines) {
    const main = line.match(/^\s*(\d+)\s+\/.*\.app\/Contents\/MacOS\/(?:Electron|OpenArc) /)
    if (!main || line.includes(' --type=') || !line.includes(' --use-mock-keychain ') || !line.includes(' --oa-isolated-test ')) continue
    const dir = line.match(/ --user-data-dir=(.+?)(?= --|$)/)?.[1]
    const port = line.match(/ --remote-debugging-port=(\d+)(?: |$)/)?.[1]
    const debuggerPort = line.match(/ --inspect(?:-brk)?=(\d+)(?: |$)/)?.[1]
    if (!dir || !port || (profile !== undefined && dir !== profile) || (cdp !== undefined && String(cdp) !== port) || (inspect !== undefined && String(inspect) !== debuggerPort)) continue
    assertTestProfile(dir)
    matches.push({ pid: Number(main[1]), profile: dir, visible: line.includes(' --oa-visible-test=' + port + ' ') })
  }
  if (matches.length > 1) throw Error('Ambiguous test process')
  return matches[0]
}

export function assertTestDebugger(port, main = false) {
  const profile = process.env.OA_PROFILE || undefined
  const target = testProcess(main ? { inspect: port, profile } : { cdp: port, profile })
  if (!target) throw new DebuggerPending('Expected an isolated OpenArc test process on port ' + port)
  assertPortOwner(target.pid, port)
  return target
}

// Do not follow discovery redirects or use an endpoint on a different browser or port.
export function testSocketUrl(raw, port) {
  const url = new URL(raw)
  if (!validPort(port) || url.origin !== 'ws://127.0.0.1:' + port || url.username || url.password || url.hash) throw Error('Unexpected debugger endpoint')
  return url.href
}

// Retry only read-only discovery, before a socket can be opened. Leave room for the input
// and its acknowledgement within the launchers' 10 s child-process deadline.
async function discover(port, main, owner, deadline = performance.now() + 7500) {
  for (let attempt = 0; ; attempt++) {
    const { pid } = assertTestDebugger(port, main)
    if (owner.pid !== undefined && owner.pid !== pid) throw Error('Isolated browser was replaced')
    owner.pid = pid
    const timeout = Math.min(5000, Math.floor(deadline - performance.now()))
    if (timeout <= 0) throw new DiscoveryTimeout('Debugger discovery timed out')
    const signal = AbortSignal.timeout(timeout)
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: 'error', signal })
      if (!response.ok) throw Error('Debugger target list unavailable')
      return await response.json()
    } catch (err) {
      if (!signal.aborted || !['TimeoutError', 'AbortError'].includes(err.name)) throw err
      console.warn(`Debugger /json/list timed out after ${timeout} ms on port ${port} (PID ${pid})`)
      if (attempt || performance.now() >= deadline) throw new DiscoveryTimeout(err.message, { cause: err })
    }
  }
}

async function inspectPinned(port, main, owner, deadline) {
  const targets = await discover(port, main, owner, deadline)
  const { pid } = owner
  const connect = target => {
    if (!targets.includes(target)) throw Error('Unknown debugger target')
    const address = testSocketUrl(target.webSocketDebuggerUrl, port)
    assertPortOwner(pid, port)
    return new WebSocket(address)
  }
  return { pid, targets, connect }
}

export async function inspectTest(port, main = false) {
  const pinned = process.env.OA_TEST_BROWSER_PID
  return inspectPinned(port, main, { pid: pinned === undefined ? undefined : Number(pinned) })
}

// Wait through first-launch translation and pin subsequent discovery to this process.
// A disconnected debugger during shutdown does not mean the profile has been released.
export async function waitForTestWindow(port) {
  const profile = process.env.OA_PROFILE
  assertTestProfile(profile)
  const deadline = performance.now() + 60_000
  const owner = {}
  const inspect = () => inspectPinned(port, false, owner)
  while (performance.now() < deadline) {
    const instance = await inspectPinned(port, false, owner, deadline).catch(error => {
      if (error instanceof DiscoveryTimeout) return
      // Launch Services may have started the process before the debugger listens.
      if (!owner.pid && error instanceof DebuggerPending) return
      throw error
    })
    if (instance?.targets.some(t => t.url.startsWith('openarc://ui/?view=overlay'))) {
      const { pid } = owner
      const exited = () => {
        const current = testProcess({ profile })
        if (current && current.pid !== pid) throw Error('Isolated browser changed during shutdown')
        return !current
      }
      return { pid, inspect, exited }
    }
    await wait(Math.min(120, Math.max(0, deadline - performance.now())))
  }
  throw Error('Timed out opening the isolated browser on port ' + port)
}
