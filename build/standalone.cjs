const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { lstat, mkdtemp, readFile, rename, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

// Read public identity metadata only. Never log certificate names or export a key.
function configureSigning(env, run = execFileSync) {
  for (const tool of ['notarytool', 'stapler']) run('xcrun', ['--find', tool])
  if (!env.CSC_LINK) {
    const identities = run('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    const teams = new Set(Array.from(identities.matchAll(/"Developer ID Application: .+ \(([A-Z0-9]{10})\)"\s*$/gm), match => match[1]))
    const selected = env.OPENARC_SIGNING_TEAM_ID || env.APPLE_TEAM_ID
    if (!teams.size || (selected && !teams.has(selected))) {
      throw Error('No matching Developer ID Application certificate with a private key. In Xcode, open Settings → Accounts → Manage Certificates and add Developer ID Application for your team.')
    }
    if (!selected) {
      if (teams.size !== 1) throw Error('Multiple signing teams available. Select one with APPLE_TEAM_ID.')
      env.APPLE_TEAM_ID = [...teams][0]
    }
  }
  if (!env.APPLE_KEYCHAIN_PROFILE && !env.APPLE_ID && !env.APPLE_APP_SPECIFIC_PASSWORD && !env.APPLE_API_KEY && !env.APPLE_API_KEY_ID && !env.APPLE_API_ISSUER) {
    env.APPLE_KEYCHAIN_PROFILE = 'OpenArc'
  }
}

async function finishDownloads({ output, source, version, instructions, signOff, verifyArchive, checkInputs, run }) {
  const staging = await mkdtemp(join(output, '.assembling-'))
  const checksums = []
  async function add(name, data) {
    await writeFile(join(staging, name), data, { flag: 'wx' })
    checksums.push(createHash('sha256').update(data).digest('hex') + '  ' + name)
  }
  for (const [arch, suffix, label] of [['arm64', '-arm64', 'Apple-Silicon'], ['x64', '', 'Intel']]) {
    const path = join(output, `OpenArc-${version}${suffix}.dmg`)
    async function verify() {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size) throw Error('Expected a nonempty disk image')
      run('hdiutil', ['verify', path])
      const data = await readFile(path)
      await verifyArchive(path, data, arch)
      return data
    }
    await verify()
    await signOff(path)
    await add(`OpenArc-${version}-${label}.dmg`, await verify())
  }
  checkInputs()
  if (instructions) await add('BETA.md', instructions)
  await add(source.name, source.data)
  await writeFile(join(staging, 'SHA256SUMS.txt'), checksums.join('\n') + '\n', { flag: 'wx' })
  // Keep builder logs, intermediate apps and pre-stapling blockmaps out of the public set.
  const downloads = join(output, 'downloads')
  await rename(staging, downloads)
  return { output: downloads }
}

module.exports = { configureSigning, finishDownloads }
