// The real src/main/secrets.ts over a synthetic Keychain. The fake may answer at once: Electron's calls never do.
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')

const compiled = ts.transpileModule(readFileSync(join(__dirname, '../../../../src/main/secrets.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const later = () => new Promise(resolve => setImmediate(resolve))

/** `vault` has isEncryptionAvailable, encryptString and decryptString. Its methods are looked up on each call. */
module.exports = vault => {
  const locked = () => { if (!vault.isEncryptionAvailable()) throw Error('Locked') }
  const safeStorage = {
    async encryptStringAsync(text) {
      await later()
      locked()
      return text === 'check' ? Buffer.from('v10') : vault.encryptString(text)
    },
    async decryptStringAsync(bytes) {
      await later()
      locked()
      return { result: vault.decryptString(bytes), shouldReEncrypt: false }
    }
  }
  const api = {}
  new Function('exports', 'require', compiled)(api, id => {
    if (id !== 'electron') throw Error('Unexpected dependency ' + id)
    return { safeStorage }
  })
  return api
}

/** Lets everything started so far finish, however many Keychain calls it makes one after another. */
module.exports.settle = async () => { for (let i = 0; i < 24; i++) await later() }
