const { readdir } = require('node:fs/promises')
const { join } = require('node:path')
const { checkApp } = require('./privacy.cjs')
const { repository } = require('./repository.cjs')
const { verifyFuses, vmpRequired } = require('./vmp-verify.cjs')

function betaOptions(env) {
  if (env.OPENARC_DMG_PUSH && !['0', '1'].includes(env.OPENARC_DMG_PUSH)) throw Error('Set OPENARC_DMG_PUSH to 0 or 1, or leave it unset')
  const customPush = env.OPENARC_DMG_PUSH === '1' && (env.OPENARC_PUSH_URL || env.OPENARC_PUSH_ORIGIN || (env.OPENARC_PUSH_PROVIDER && env.OPENARC_PUSH_PROVIDER !== 'google'))
  if (vmpRequired(env) || customPush) throw Error('Use pnpm dmg for VMP or a custom Web Push service')
  if (env.OPENARC_RELEASE_REPOSITORY && !repository(env.OPENARC_RELEASE_REPOSITORY)) throw Error('Set OPENARC_RELEASE_REPOSITORY to the public GitHub owner/repository for download and support links, or leave it unset')
  const disablePush = env.OPENARC_DMG_PUSH === '0' || env.OPENARC_PUSH_PROVIDER === 'none'
  // This local-only CLI must never discover an identity, import a certificate or use a release service.
  for (const key of Object.keys(env)) {
    // The public project address only fills in Help, issue and download links.
    if (key !== 'OPENARC_RELEASE_REPOSITORY' && /^(APPLE_|CSC_|WIN_CSC_|OPENARC_|EVS_|GH_TOKEN$|GITHUB_(RELEASE_)?TOKEN$|VITEST$)/.test(key)) delete env[key]
  }
  if (disablePush) {
    env.OPENARC_DMG_PUSH = '0'
    env.OPENARC_PUSH_PROVIDER = 'none'
  }
  env.USE_HARD_LINKS = 'false'
  env.CSC_IDENTITY_AUTO_DISCOVERY = 'false'
  return {
    forceCodeSigning: false,
    mac: { identity: null, notarize: false },
    dmg: { sign: false, writeUpdateInfo: false },
    publish: null,
    afterPack: require('./vmp-sign.cjs').standalone,
    afterSign: signBetaApp
  }
}

function verifyAdHoc(path, run, inspect) {
  const image = path.endsWith('.dmg')
  run('codesign', image ? ['--verify', '--strict', path] : ['--verify', '--deep', '--strict', path])
  const { status, stderr } = inspect('codesign', ['--display', '--verbose=4', path], { encoding: 'utf8' })
  if (status !== 0 || !/^Signature=adhoc$/m.test(stderr) || /^(Authority=|TeamIdentifier=(?!not set$))/m.test(stderr)) {
    throw Error('Expected an ad-hoc signature without a signing team')
  }
  if (!image && (!/^Identifier=com\.openarc\.browser(?:\.|$)/m.test(stderr) || !/^CodeDirectory .*flags=.*\bruntime\b/m.test(stderr))) {
    throw Error('Expected OpenArc with hardened runtime')
  }
}

async function signBetaApp({ appOutDir }, run, inspect, readFuses) {
  const app = join(appOutDir, 'OpenArc.app')
  // Pass "-" directly to the signer. Builder can treat it as a partial identity name.
  await require('./mac-sign.cjs').sign({
    app, platform: 'darwin', type: 'distribution', identity: '-', identityValidation: false,
    preEmbedProvisioningProfile: false, preAutoEntitlements: false, gatekeeperAssess: false,
    optionsForFile: () => ({ hardenedRuntime: true, timestamp: 'none' })
  })
  verifyAdHoc(app, run, inspect)
  const frameworks = join(app, 'Contents/Frameworks')
  for (const name of await readdir(frameworks)) {
    if (name.endsWith('.app')) verifyAdHoc(join(frameworks, name), run, inspect)
  }
  checkApp(app)
  await verifyFuses(app, readFuses)
  return 'adhoc'
}

function signBetaImage(path, run, inspect) {
  run('codesign', ['--force', '--sign', '-', '--timestamp=none', path])
  verifyAdHoc(path, run, inspect)
}

module.exports = { betaOptions, verifyAdHoc, signBetaImage }
