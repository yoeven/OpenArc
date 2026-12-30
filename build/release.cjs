const { execFileSync, spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { lstat, mkdir, mkdtemp, readdir, readFile, rename, writeFile } = require('node:fs/promises')
const { createRequire } = require('node:module')
const { basename, dirname, join, relative } = require('node:path')
const { isDeepStrictEqual } = require('node:util')
const { gzipSync, gunzipSync } = require('node:zlib')
const { name, version } = require('../package.json')
const { publishRelease } = require('./publish-release.cjs')
const { repository } = require('./repository.cjs')
const { pushConfig } = require('./push-config.cjs')
const { checkApp, checkData } = require('./privacy.cjs')
const { sourceSnapshot } = require('./source.cjs')
const { appContents, compareArchive } = require('./archive-check.cjs')
const { checkVmpClient, runVmp, verifyFuses, vmpRequired } = require('./vmp-verify.cjs')

// Use the same YAML parser and block checksum implementation as the locked builder.
const builderRequire = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { load, JSON_SCHEMA } = builderRequire('js-yaml')
const { parse: parsePlist } = builderRequire('plist')
const { serializeToYaml } = builderRequire('builder-util')
const { blake2b } = builderRequire('@noble/hashes/blake2.js')
const { buildBlockMap } = builderRequire('app-builder-lib/out/targets/blockmap/blockmap')
const { appleCertificatePrefixes } = builderRequire('app-builder-lib/out/codeSign/macCodeSign')

function githubToken(env) {
  return env.GH_TOKEN?.trim() || env.GITHUB_TOKEN?.trim() || ''
}

function signingTeam(env) {
  return env.OPENARC_SIGNING_TEAM_ID || env.APPLE_TEAM_ID || ''
}

function releaseOptions(env, releaseVersion = version, mode = 'publish') {
  if (!['dmg', 'publish', 'candidate'].includes(mode)) throw new Error('Unknown release mode')
  const errors = []
  const standalone = mode === 'dmg'
  const vmp = vmpRequired(env) || !standalone
  const target = env.OPENARC_RELEASE_REPOSITORY || ''
  const destination = repository(target)
  if (!standalone || env.OPENARC_DMG_PUSH === '1') {
    try {
      if (!pushConfig(env) && standalone) errors.push('For Web Push, set OPENARC_PUSH_PROVIDER=google or configure OPENARC_PUSH_URL and OPENARC_PUSH_ORIGIN for Autopush')
    } catch (error) {
      errors.push(error.message)
    }
  } else if (env.OPENARC_PUSH_PROVIDER && !['google', 'none'].includes(env.OPENARC_PUSH_PROVIDER)) {
    errors.push('Set OPENARC_PUSH_PROVIDER=google or none alone, or omit it to configure Autopush')
  }
  if (standalone) {
    if (target && !destination) errors.push('Set OPENARC_RELEASE_REPOSITORY to the public GitHub owner/repository for download and support links, or leave it unset')
    if (env.OPENARC_DMG_PUSH && !['0', '1'].includes(env.OPENARC_DMG_PUSH)) errors.push('Set OPENARC_DMG_PUSH to 0 or 1, or leave it unset')
  } else {
    if (!destination) errors.push('Set OPENARC_RELEASE_REPOSITORY to the GitHub owner/repository for updates')
    if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(releaseVersion)) errors.push('An update feed requires a stable major.minor.patch version')
    // MacUpdater checks the entire case-sensitive URL path for "arm64", including the GitHub repository and tag.
    if (`/${target}/releases/download/v${releaseVersion}/`.includes('arm64')) {
      errors.push('Intel updates require OPENARC_RELEASE_REPOSITORY and the version to omit the lowercase string "arm64"')
    }
  }
  if (mode === 'publish' && !/^[.\w/=+-]+$/.test(githubToken(env))) errors.push('Set GH_TOKEN or GITHUB_TOKEN')
  const team = signingTeam(env)
  if (!/^[A-Z0-9]{10}$/.test(team)) errors.push('Set APPLE_TEAM_ID or OPENARC_SIGNING_TEAM_ID to the 10-character Apple signing team ID')
  if (env.OPENARC_SIGNING_TEAM_ID && env.APPLE_TEAM_ID && env.APPLE_TEAM_ID !== team) errors.push('APPLE_TEAM_ID and OPENARC_SIGNING_TEAM_ID must match')
  const identity = env.CSC_NAME?.trim()
  // CSC_LINK supplies a keychain. With discovery disabled, Builder still needs an explicit identity.
  if (env.CSC_IDENTITY_AUTO_DISCOVERY === 'false' && !identity) errors.push('Set CSC_NAME for signing or enable identity discovery')
  if (identity === '-' || appleCertificatePrefixes.some(prefix => identity?.startsWith(prefix))) {
    errors.push('Set CSC_NAME to the certificate name without the type prefix, or its fingerprint')
  }
  // Builder would hard-link the checked-in native helper to the copy it signs.
  if (env.USE_HARD_LINKS === 'true' || env.VITEST != null) errors.push('Unset USE_HARD_LINKS and VITEST for release builds')
  // electron-builder selects the first configured method, even when it is incomplete.
  const api = ['APPLE_API_KEY', 'APPLE_API_KEY_ID', 'APPLE_API_ISSUER']
  const required = env.APPLE_ID || env.APPLE_APP_SPECIFIC_PASSWORD
    ? ['APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD', 'APPLE_TEAM_ID']
    : api.some((name) => env[name]) ? api : ['APPLE_KEYCHAIN_PROFILE']
  const missing = required.filter((name) => !env[name]?.trim())
  if (missing.length) errors.push(`Configure Apple notarization credentials. Missing ${missing.join(', ')}`)
  if (errors.length) throw new Error(errors.join('\n'))
  return {
    forceCodeSigning: true,
    mac: { identity: identity || `(${team})` },
    dmg: { sign: true },
    publish: standalone ? null : { provider: 'github', ...destination },
    afterPack: vmp ? require('./vmp-sign.cjs').default : require('./vmp-sign.cjs').standalone,
    afterSign: vmp ? verifyApp : verifyAppleApp
  }
}

function verifySignature(path, run, inspect) {
  const image = path.endsWith('.dmg')
  run('codesign', image ? ['--verify', '--strict', path] : ['--verify', '--deep', '--strict', path])
  const details = inspect('codesign', ['--display', '--verbose=4', path], { encoding: 'utf8' })
  if (details.status !== 0 || !/^Authority=Developer ID Application:/m.test(details.stderr)) throw new Error('Expected a Developer ID Application signature')
  const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(details.stderr)?.[1]
  if (!team || !/^Timestamp=.+/m.test(details.stderr)) throw new Error('Missing signing team or secure timestamp')
  if (!image && (!/^Identifier=com\.openarc\.browser$/m.test(details.stderr) || !/^CodeDirectory .*flags=.*\bruntime\b/m.test(details.stderr))) {
    throw new Error('Expected OpenArc with hardened runtime')
  }
  return team
}

async function verifyCdmEntitlements(app, inspect) {
  const frameworks = join(app, 'Contents/Frameworks')
  const cdm = join(frameworks, 'OpenArc Helper.app')
  const helpers = (await readdir(frameworks)).filter(name => name.endsWith('.app')).map(name => join(frameworks, name))
  if (!helpers.includes(cdm)) throw new Error('Missing OpenArc Helper for Widevine')
  for (const path of [app, ...helpers]) {
    const { status, stdout } = inspect('codesign', ['--display', '--entitlements', '-', '--xml', path], { encoding: 'utf8' })
    if (status !== 0) throw new Error('Could not inspect signed entitlements for ' + basename(path))
    const exemption = stdout.trim() ? parsePlist(stdout)['com.apple.security.cs.disable-library-validation'] : undefined
    if (path === cdm && exemption !== true) throw new Error('Missing Widevine loader entitlement on OpenArc Helper')
    if (path !== cdm && exemption !== undefined && exemption !== false) throw new Error('Unexpected Widevine loader entitlement on ' + basename(path))
  }
}

async function verifyAppleApp({ appOutDir, packager }, run = execFileSync, inspect = spawnSync, readFuses) {
  const app = join(appOutDir, packager.appInfo.productFilename + '.app')
  checkApp(app)
  const team = verifySignature(app, run, inspect)
  await verifyCdmEntitlements(app, inspect)
  run('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' })
  run('spctl', ['--assess', '--type', 'execute', app])
  await verifyFuses(app, readFuses)
  return team
}

async function verifyApp(context, run = execFileSync, inspect = spawnSync, readFuses, env = process.env) {
  const team = await verifyAppleApp(context, run, inspect, readFuses)
  runVmp('verify-pkg', context.appOutDir, run, env)
  return team
}

function loadUpdateYaml(data, name) {
  try {
    const value = load(data, { schema: JSON_SCHEMA })
    // Parsed equality alone misses comments, directives and alternate encodings.
    if (data.equals(Buffer.from(serializeToYaml(value)))) return value
  } catch {
    // Parser diagnostics can contain private input.
  }
  throw new Error('Invalid ' + name)
}

function verifyEmbeddedFeed(data, publish) {
  const feed = loadUpdateYaml(data, 'embedded update feed')
  if (!isDeepStrictEqual(feed, { ...publish, updaterCacheDirName: name + '-updater' })) throw new Error('Unexpected embedded update feed')
}

function onlyKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key))
}

function parseUpdateManifest(data) {
  checkData(data, 'latest-mac.yml')
  const manifest = loadUpdateYaml(data, 'latest-mac.yml')
  if (!onlyKeys(manifest, ['version', 'files', 'path', 'sha512', 'releaseDate']) || manifest.version !== version ||
      !Array.isArray(manifest.files) || !manifest.files.every(file => onlyKeys(file, ['url', 'sha512', 'size']))) {
    throw new Error('Unexpected metadata in latest-mac.yml')
  }
  const date = manifest.releaseDate
  if (date !== undefined && (typeof date !== 'string' || !/^\d{4}-/.test(date) || new Date(date).toJSON() !== date)) {
    throw new Error('Invalid release date in latest-mac.yml')
  }
  return manifest
}

function verifyBlockmap(data, archive, name) {
  const invalid = new Error(`Invalid blockmap for ${name}`)
  let map
  try {
    map = JSON.parse(gunzipSync(data))
  } catch {
    throw invalid
  }
  const file = map?.files?.[0]
  if (!onlyKeys(map, ['version', 'files']) || map.version !== '2' || !Array.isArray(map.files) || map.files.length !== 1 ||
      !onlyKeys(file, ['name', 'offset', 'checksums', 'sizes']) || file.offset !== 0 || file.name !== 'file' ||
      !Array.isArray(file.sizes) || !Array.isArray(file.checksums) || file.sizes.length !== file.checksums.length) throw invalid
  let offset = 0
  for (const [index, size] of file.sizes.entries()) {
    if (!Number.isSafeInteger(size) || size <= 0 || offset + size > archive.length) throw invalid
    const checksum = blake2b(archive.subarray(offset, offset + size), { dkLen: 18 })
    if (Buffer.from(checksum).toString('base64') !== file.checksums[index]) throw invalid
    offset += size
  }
  if (offset !== archive.length) throw invalid
  // Reject gzip names, comments and extra members, plus duplicate or escaped JSON keys.
  const json = JSON.stringify(map)
  if (!data.equals(gzipSync(json, { level: 9 }))) throw invalid
}

async function verifyArtifacts(output, run, verifyArchive) {
  const assets = []
  async function readAsset(name) {
    const path = join(output, name)
    if (!(await lstat(path)).isFile()) throw new Error(`Expected a regular file for ${name}`)
    const data = await readFile(path)
    if (!data.length) throw new Error(`Empty release file ${name}`)
    assets.push({ path, name, size: data.length, digest: 'sha256:' + createHash('sha256').update(data).digest('hex') })
    return data
  }
  const manifest = parseUpdateManifest(await readAsset('latest-mac.yml'))
  const names = ['', '-arm64'].flatMap((suffix) => [`OpenArc-${version}${suffix}-mac.zip`, `OpenArc-${version}${suffix}.dmg`])
  if (manifest.files.length !== names.length) {
    throw new Error('Expected both ZIPs and both DMGs for this version in latest-mac.yml')
  }
  for (const name of names) {
    const entry = manifest.files.find((file) => file.url === name)
    const archive = await readAsset(name)
    const hash = createHash('sha512').update(archive).digest('base64')
    if (entry?.size !== archive.length || entry.sha512 !== hash ||
        (name === names[0] && (manifest.path !== name || manifest.sha512 !== hash))) {
      throw new Error(`Invalid latest-mac.yml entry for ${name}`)
    }
    verifyBlockmap(await readAsset(name + '.blockmap'), archive, name)
    if (name.endsWith('.zip')) run('unzip', ['-tq', join(output, name)])
    else run('hdiutil', ['verify', join(output, name)])
    await verifyArchive(join(output, name), archive, name.includes('-arm64') ? 'arm64' : 'x64')
  }
  return { assets, manifest }
}

async function notarizeImage(path) {
  const { MacTargetHelper } = builderRequire('app-builder-lib/out/mac/MacTargetHelper')
  const { notarize } = builderRequire('@electron/notarize')
  const options = MacTargetHelper.getNotarizeOptions(path)
  if (!options) throw new Error('Missing disk image notarization credentials')
  try {
    await notarize(options)
  } catch {
    throw new Error('Disk image notarization or stapling failed')
  }
}

async function signOffImage(image, team, run, inspect, notarize) {
  if (verifySignature(image, run, inspect) !== team) throw new Error('Mismatched signing team for disk image')
  await notarize(image)
  if (verifySignature(image, run, inspect) !== team) throw new Error('Unexpected signature after stapling disk image')
  run('xcrun', ['stapler', 'validate', image], { stdio: 'inherit' })
  run('spctl', ['--assess', '--type', 'open', '--context', 'context:primary-signature', image])
}

async function finalizeImages(output, team, run, inspect, notarize, verifyArchive) {
  // Builder signs disk images, but only notarizes the apps. Stapling changes
  // the image bytes, so refresh their blockmaps and verify the final feed.
  const { manifest } = await verifyArtifacts(output, run, verifyArchive)
  for (const file of manifest.files.filter(file => file.url.endsWith('.dmg'))) {
    const image = join(output, file.url)
    await signOffImage(image, team, run, inspect, notarize)
    Object.assign(file, await buildBlockMap(image, 'gzip', image + '.blockmap'))
  }
  await writeFile(join(output, 'latest-mac.yml'), serializeToYaml(manifest, false, true))
  return (await verifyArtifacts(output, run, verifyArchive)).assets
}

function configureDmgPush(env) {
  if (env.OPENARC_DMG_PUSH === '0' || env.OPENARC_PUSH_PROVIDER === 'none') {
    env.OPENARC_PUSH_PROVIDER = 'none'
    delete env.OPENARC_PUSH_URL
    delete env.OPENARC_PUSH_ORIGIN
  } else if (env.OPENARC_DMG_PUSH !== '1') {
    delete env.OPENARC_PUSH_URL
    delete env.OPENARC_PUSH_ORIGIN
    if (env.OPENARC_PUSH_PROVIDER !== 'google') delete env.OPENARC_PUSH_PROVIDER
  }
}

// Preflight and packaging must agree on the feed, including the standalone push defaults.
function dmgMode(env) {
  if (env.OPENARC_DMG_UPDATES && !['0', '1'].includes(env.OPENARC_DMG_UPDATES)) throw new Error('Set OPENARC_DMG_UPDATES to 0 or 1, or leave it unset')
  releaseOptions(env, version, 'dmg')
  if (env.OPENARC_DMG_UPDATES === '0' || (!env.OPENARC_RELEASE_REPOSITORY && env.OPENARC_DMG_UPDATES !== '1')) return 'dmg'
  configureDmgPush(env)
  releaseOptions(env, version, 'candidate')
  return 'candidate'
}

async function buildCandidate(env, { builder, root, notarize, run = execFileSync, inspect = spawnSync, readFuses, compare = compareArchive }, mode = 'candidate') {
  const beta = mode === 'beta'
  const config = beta ? require('./beta.cjs').betaOptions(env) : releaseOptions(env, version, mode)
  const standalone = beta || mode === 'dmg'
  const verify = config.afterSign
  const team = beta ? 'adhoc' : signingTeam(env)
  // The release CLI runs in its own process. Keep publishing credentials out of build tools.
  delete env.GH_TOKEN
  delete env.GITHUB_TOKEN
  delete env.GITHUB_RELEASE_TOKEN
  if (standalone) configureDmgPush(env)
  else env.VMP_REQUIRED = '1'
  if (vmpRequired(env)) checkVmpClient(env, run)
  // Builder uses native zip on macOS. Omit local UID/GID fields before it computes blockmaps.
  env.ZIPOPT = '-X'
  const source = sourceSnapshot(root)
  if (source.name !== `OpenArc-${version}-source.tar.gz`) throw new Error('Source version does not match release version')
  const checkInputs = () => {
    const current = sourceSnapshot(root)
    if (current.sha256 !== source.sha256 || current.revision !== source.revision) throw new Error('Source changed during the release build')
  }
  const directory = join(root, 'release')
  await mkdir(directory, { recursive: true })
  if (!(await lstat(directory)).isDirectory()) throw new Error('Expected a local release directory')
  const output = await mkdtemp(join(directory, mode + '-'))
  const vite = join(dirname(require.resolve('electron-vite/package.json')), 'bin/electron-vite.js')
  const compilerEnv = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('EVS_')))
  run(process.execPath, [vite, 'build'], { cwd: root, stdio: 'inherit', env: compilerEnv })
  checkInputs()
  const signed = new Map()
  config.directories = { output }
  config.afterSign = async (context) => {
    const identity = await verify(context, run, inspect, readFuses, env)
    if (team !== identity) throw new Error('Mismatched signing team for OpenArc')
    const app = join(context.appOutDir, 'OpenArc.app', 'Contents')
    const feed = join(app, 'Resources', 'app-update.yml')
    if (standalone) {
      try {
        await lstat(feed)
        throw new Error('Unexpected update feed in standalone app')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    } else verifyEmbeddedFeed(await readFile(feed), config.publish)
    const arch = builder.Arch[context.arch]
    const slice = arch === 'x64' ? 'x86_64' : arch
    for (const binary of ['MacOS/OpenArc', 'Frameworks/Electron Framework.framework/Electron Framework', 'Resources/native/openarc-windows.node']) {
      run('lipo', [join(app, binary), '-verify_arch', slice])
    }
    signed.set(arch, await appContents(dirname(app)))
  }
  // Builder snapshots its return paths before writing the combined manifest.
  const targets = standalone ? builder.Platform.MAC.createTarget('dmg', builder.Arch.arm64, builder.Arch.x64) : builder.Platform.MAC.createTarget()
  await builder.build({ projectDir: root, targets, config, publish: 'never' })
  if (!signed.has('arm64') || !signed.has('x64')) throw new Error('Missing verified arm64 or x64 app')
  const verifyArchive = (path, bytes, arch) => compare(path, bytes, signed.get(arch))
  if (standalone) {
    const signOff = beta ? path => require('./beta.cjs').signBetaImage(path, run, inspect) : path => signOffImage(path, team, run, inspect, notarize)
    const instructions = beta ? await readFile(join(root, 'BETA.md')) : null
    return require('./standalone.cjs').finishDownloads({ output, source, version, instructions, signOff, verifyArchive, checkInputs, run })
  }
  const assets = await finalizeImages(output, team, run, inspect, notarize, verifyArchive)
  checkInputs()
  // A GitHub tag may point to a different tree. Ship the inputs captured before Vite.
  const path = join(output, source.name)
  await writeFile(path, source.data, { flag: 'wx' })
  assets.unshift({ path, name: source.name, size: source.data.length, digest: 'sha256:' + source.sha256 })
  return { output, assets, target: config.publish }
}

async function release(env, options) {
  const token = githubToken(env)
  const { target, assets } = await buildCandidate(env, options, 'publish')
  await publishRelease(target, version, assets, token, options.request, options.log || console.log)
}

async function stageUpdateDownloads({ output, assets }) {
  const staging = await mkdtemp(join(output, '.assembling-'))
  const checksums = []
  for (const { path, name, size, digest } of assets) {
    if (name !== basename(name) || path !== join(output, name) || !(await lstat(path)).isFile()) throw new Error('Invalid update asset')
    const data = await readFile(path)
    const hash = createHash('sha256').update(data).digest('hex')
    if (data.length !== size || 'sha256:' + hash !== digest) throw new Error('Update asset changed after verification')
    await writeFile(join(staging, name), data, { flag: 'wx' })
    checksums.push(hash + '  ' + name)
  }
  await writeFile(join(staging, 'SHA256SUMS.txt'), checksums.join('\n') + '\n', { flag: 'wx' })
  const downloads = join(output, 'downloads')
  await rename(staging, downloads)
  return downloads
}

async function main() {
  const command = process.argv[2]
  if (process.argv.length !== 3 || !['--check', '--check-candidate', '--candidate', '--publish', '--check-dmg', '--dmg', '--beta'].includes(command)) {
    throw new Error('Choose --check, --check-candidate, --candidate, --publish, --check-dmg, --dmg or --beta')
  }
  const root = join(__dirname, '..')
  const dmg = command === '--check-dmg' || command === '--dmg'
  if (dmg) require('./standalone.cjs').configureSigning(process.env)
  const mode = dmg ? dmgMode(process.env) : command === '--beta' ? 'beta' : command === '--check' || command === '--publish' ? 'publish' : 'candidate'
  if (command === '--check' || command === '--check-candidate' || command === '--check-dmg') {
    sourceSnapshot(root)
    releaseOptions(process.env, version, mode)
    if (mode !== 'dmg' || vmpRequired()) {
      const client = checkVmpClient()
      console.log(`castLabs EVS ${client} available. The build requires 3PL approval and current authorization for the OpenArc security fuses.`)
    }
    if (mode === 'dmg') return console.log('Manual DMG checks passed. No automatic updates. The build will verify Apple credentials, signing and notarization.')
    return console.log('Automatic updates configured. The release build still needs to pass signing and notarization checks.')
  }
  const options = { builder: require('electron-builder'), notarize: notarizeImage, root }
  if (command === '--publish') return release(process.env, { ...options, request: fetch })
  const result = await buildCandidate(process.env, options, mode)
  const output = dmg && mode === 'candidate' ? await stageUpdateDownloads(result) : result.output
  if (mode === 'beta' && !process.env.OPENARC_RELEASE_REPOSITORY) console.warn('Do not publish this build. Without OPENARC_RELEASE_REPOSITORY, Check for Updates… cannot find a newer version and the app has no help, issue or download links.')
  if (mode === 'beta') return console.log('Verified ad-hoc beta in ' + relative(root, output) + '. No Apple notarization or publication.')
  console.log((mode === 'dmg' ? 'Verified manual disk images, source and checksums in ' : 'Verified release candidate with automatic updates in ') + relative(root, output) + '. Nothing was published.')
}

if (require.main === module) main().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})

module.exports = { dmgMode, stageUpdateDownloads, releaseOptions, verifyApp, buildCandidate, release, verifyEmbeddedFeed, parseUpdateManifest, verifyBlockmap }
