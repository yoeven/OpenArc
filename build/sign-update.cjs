// Signs a release's checksums for the updater: OPENARC_UPDATE_KEY="$(cat key.pem)" node build/sign-update.cjs path/to/downloads
const { createPrivateKey, createPublicKey, sign, verify } = require('node:crypto')
const { readFileSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { version } = require('../package.json')

function signUpdate(directory, secret, trusted = require('../src/shared/updateKey.json').ed25519) {
  if (!secret?.trim()) throw Error('Set OPENARC_UPDATE_KEY to the private update key')
  let key
  try {
    key = createPrivateKey(secret)
  } catch {
    throw Error('OPENARC_UPDATE_KEY is not a readable private key')
  }
  const file = join(directory, 'SHA256SUMS.txt')
  const sums = readFileSync(file)
  for (const label of ['Apple-Silicon', 'Intel']) {
    if (!new RegExp(`^[0-9a-f]{64}  OpenArc-${version.replaceAll('.', '\\.')}-${label}\\.dmg$`, 'm').test(sums)) throw Error('Missing the ' + label + ' checksum for ' + version)
  }
  const signature = sign(null, sums, key)
  // Installed copies only trust the key they were built with.
  if (!verify(null, sums, createPublicKey({ key: Buffer.from(trusted, 'base64'), format: 'der', type: 'spki' }), signature)) throw Error('OPENARC_UPDATE_KEY does not match src/shared/updateKey.json')
  writeFileSync(file + '.sig', signature.toString('base64') + '\n')
}

if (require.main === module) {
  if (process.argv.length !== 3) throw Error('Usage: node build/sign-update.cjs path/to/downloads')
  signUpdate(process.argv[2], process.env.OPENARC_UPDATE_KEY)
  console.log('Signed the checksums for ' + version)
}

module.exports = { signUpdate }
