// CRX3 packages signed with throwaway author and Web Store keys. Only a patched verifier accepts them.
const crypto = require('node:crypto')
const fromStore = require('node:module').createRequire(require.resolve('electron-chrome-web-store'))
const AdmZip = fromStore('adm-zip')
const Pbf = fromStore('pbf').default
const sha = data => crypto.createHash('sha256').update(data).digest('hex')
const productionKey = '61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf'
const author = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
const store = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const spki = pair => pair.publicKey.export({ type: 'spki', format: 'der' })
const idBytes = Buffer.from(sha(spki(author)).slice(0, 32), 'hex')
const id = [...idBytes.toString('hex')].map(h => String.fromCharCode(97 + parseInt(h, 16))).join('')

function message(fields) {
  const pbf = new Pbf()
  for (const [tag, data] of fields) pbf.writeBytesField(tag, data)
  return Buffer.from(pbf.finish())
}

function sign(files, { proofs = [author, store], declared = idBytes } = {}) {
  const zip = new AdmZip()
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content))
  const content = zip.toBuffer()
  const signedHeader = message([[1, declared]])
  const length = Buffer.alloc(4)
  length.writeUInt32LE(signedHeader.length)
  const data = Buffer.concat([Buffer.from('CRX3 SignedData\0'), length, signedHeader, content])
  const header = message([...proofs.map(pair => [pair === store ? 3 : 2,
    message([[1, spki(pair)], [2, crypto.sign('sha256', data, pair.privateKey)]])]), [10000, signedHeader]])
  const prefix = Buffer.alloc(12)
  prefix.write('Cr24')
  prefix.writeUInt32LE(3, 4)
  prefix.writeUInt32LE(header.length, 8)
  return Buffer.concat([prefix, header, content])
}

module.exports = { author, fromStore, id, productionKey, sha, sign, spki, store }
