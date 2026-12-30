const { execFileSync } = require('node:child_process')
const { lstatSync, realpathSync } = require('node:fs')
const { createRequire } = require('node:module')
const { homedir } = require('node:os')
const { basename, dirname, join, resolve } = require('node:path')

const builderRequire = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { satisfies } = builderRequire('semver')
const { FuseVersion, FuseV1Options: fuse, getCurrentFuseWire } = builderRequire('@electron/fuses')
const fuses = Object.freeze({
  version: FuseVersion.V1,
  [fuse.RunAsNode]: false,
  [fuse.EnableNodeOptionsEnvironmentVariable]: false,
  [fuse.EnableNodeCliInspectArguments]: false,
  [fuse.EnableCookieEncryption]: true,
  [fuse.EnableEmbeddedAsarIntegrityValidation]: true,
  [fuse.OnlyLoadAppFromAsar]: true,
  [fuse.GrantFileProtocolExtraPrivileges]: false
})

async function verifyFuses(app, read = getCurrentFuseWire) {
  const wire = await read(app)
  if (wire.version !== fuses.version) throw Error('Unexpected Electron fuse version')
  for (const [key, expected] of Object.entries(fuses)) {
    // @electron/fuses returns the bytes for ASCII "0" and "1".
    if (key !== 'version' && wire[key] !== (expected ? 49 : 48)) throw Error('Unexpected Electron fuse setting for ' + fuse[key])
  }
}

const client = ['-I', '-m', 'castlabs_evs.vmp']
const offline = { PATH: '/usr/bin:/bin', HOME: '/var/empty' }
const python = env => env.EVS_PYTHON || join(homedir(), '.castlabs-evs', 'bin', 'python')

function vmpRequired(env = process.env) {
  if (env.VMP_REQUIRED && !['0', '1'].includes(env.VMP_REQUIRED)) throw Error('Set VMP_REQUIRED to 1 or 0, or leave it unset')
  return env.VMP_REQUIRED === '1'
}

function minimumValidity(env) {
  const days = env.EVS_MIN_DAYS
  if (!days) return []
  if (!/^\d+$/.test(days) || !Number.isSafeInteger(Number(days))) throw Error('EVS_MIN_DAYS must be a nonnegative whole number of days')
  return ['--min-days', days]
}

function checkVmpClient(env = process.env, run = execFileSync) {
  minimumValidity(env)
  let output
  try {
    output = run(python(env), [...client, '--version'], { env: offline, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 })
  } catch {
    throw Error('Cannot run castLabs EVS. Set EVS_PYTHON to a Python environment with castlabs-evs 1.3.2 or later.')
  }
  const version = /^vmp\.py (\d+\.\d+\.\d+)$/.exec(output.trim())?.[1]
  if (!version || !satisfies(version, '>=1.3.2')) throw Error('OpenArc requires castlabs-evs 1.3.2 or later for 3PL signing.')
  return version
}

function checkMacPackage(directory, signing) {
  const app = join(realpathSync(directory), 'OpenArc.app')
  const framework = join(app, 'Contents/Frameworks/Electron Framework.framework/Versions/A')
  const binary = join(framework, 'Electron Framework')
  const resources = join(framework, 'Resources')
  const executable = lstatSync(binary, { throwIfNoEntry: false })
  if (!executable?.isFile() || !executable.size || !lstatSync(resources, { throwIfNoEntry: false })?.isDirectory() || realpathSync(binary) !== binary) {
    throw Error('Expected the OpenArc Electron framework for VMP signing and verification.')
  }
  const signature = lstatSync(join(resources, 'Electron Framework.sig'), { throwIfNoEntry: false })
  if (!signature && signing) return
  if (!signature?.isFile() || !signature.size || signature.nlink !== 1) throw Error('Missing or invalid Electron Framework.sig. Production VMP requires castLabs approval for the OpenArc security fuses.')
}

function runVmp(command, directory, run = execFileSync, env = process.env) {
  const signing = command === 'sign-pkg'
  if (!signing && command !== 'verify-pkg') throw Error('Unknown VMP operation')
  if (signing && !vmpRequired(env)) throw Error('VMP signing requires VMP_REQUIRED=1')
  if (process.platform === 'darwin') checkMacPackage(directory, signing)
  // Local verification never needs an account. Keep unrelated credentials and EVS policy overrides out of both operations.
  const child = { ...offline }
  if (signing) {
    for (const key of ['HOME', 'PATH', 'TMPDIR', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'EVS_ACCOUNT_NAME', 'EVS_PASSWD']) {
      if (env[key]) child[key] = env[key]
    }
  }
  const args = [...client, '--no-ask', command, '--streaming', '--name-hint', 'OpenArc', ...minimumValidity(env), resolve(directory)]
  try {
    run(python(env), args, { env: child, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    if (signing && [error.stderr, error.stdout].some(data => data?.includes('Binary signature denied'))) {
      throw Error('VMP sign-pkg failed. castLabs rejected the framework. Request approval for the OpenArc security fuses and keep file URL privileges disabled.')
    }
    const reason = signing ? 'Check castLabs 3PL approval and refresh authorization for the OpenArc security fuses.' : 'The packaged framework did not pass castLabs streaming verification.'
    throw Error(`VMP ${command} failed. ${reason}`)
  }
}

exports.runVmp = runVmp
exports.vmpRequired = vmpRequired
exports.checkVmpClient = checkVmpClient
exports.fuses = fuses
exports.verifyFuses = verifyFuses
exports.default = async ({ appOutDir, electronPlatformName, packager }) => {
  if (electronPlatformName === 'darwin') await verifyFuses(join(appOutDir, packager.appInfo.productFilename + '.app'))
  if (vmpRequired() && ['darwin', 'win32'].includes(electronPlatformName)) runVmp('verify-pkg', appOutDir)
}

async function main() {
  const target = process.argv[2]
  if (process.argv.length !== 3 || (target !== '--check' && basename(target) !== 'OpenArc.app')) throw Error('Usage: node build/vmp-verify.cjs --check | /path/to/OpenArc.app')
  const version = checkVmpClient()
  if (target === '--check') return console.log(`castLabs EVS ${version} available. Approval and signing access have not been tested.`)
  const app = resolve(target)
  await verifyFuses(app)
  runVmp('verify-pkg', dirname(app))
  console.log('OpenArc security fuses and streaming VMP signature verified. Service acceptance remains untested.')
}

if (require.main === module) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
