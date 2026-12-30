const { createRequire } = require('node:module')
const { join, resolve } = require('node:path')

const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { sign } = builder('app-builder-lib/out/codeSign/macCodeSign')

function withRuntimeEntitlements(options) {
  // Chromium's CDM service uses the ordinary utility helper. osx-sign visits both paths.
  const helper = resolve(options.app, 'Contents/Frameworks/OpenArc Helper.app')
  const executable = join(helper, 'Contents/MacOS/OpenArc Helper')
  // Explicit ad-hoc builds have no Team ID for validating their bundled frameworks.
  const adHoc = options.identity === '-'
  return {
    ...options,
    optionsForFile(file) {
      const base = options.optionsForFile(file)
      const path = resolve(file)
      if (!adHoc && path !== helper && path !== executable) return base
      return { ...base, entitlements: join(__dirname, 'entitlements.cdm.plist') }
    }
  }
}

exports.withRuntimeEntitlements = withRuntimeEntitlements
exports.sign = options => sign(withRuntimeEntitlements(options))
