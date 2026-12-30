// Exercise Builder's option selection without invoking the signer or looking up certificates.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join, resolve } = require('node:path')
const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { MacTargetHelper } = builder('app-builder-lib/out/mac/MacTargetHelper')
const { load } = builder('js-yaml')
const { parse } = builder('plist')
const root = resolve(__dirname, '../../../..')
const { mac, productName } = load(readFileSync(join(root, 'electron-builder.yml'), 'utf8'))
const { withRuntimeEntitlements, sign } = require(join(root, mac.sign))
const app = join(root, 'fixture', productName + '.app')
const helper = 'Contents/Frameworks/' + productName + ' Helper.app'
const executable = helper + '/Contents/MacOS/' + productName + ' Helper'
const cdm = 'build/entitlements.cdm.plist'
const read = path => parse(readFileSync(resolve(root, path), 'utf8'))
const baseline = {
  'com.apple.security.cs.allow-jit': true,
  'com.apple.security.device.camera': true,
  'com.apple.security.device.audio-input': true,
  'com.apple.security.device.bluetooth': true,
  'com.apple.security.personal-information.location': true,
  'com.apple.security.network.client': true
}
assert.equal(typeof sign, 'function')
assert.equal(mac.hardenedRuntime, true)
assert.equal(mac.entitlements, 'build/entitlements.mac.plist')
assert.equal(mac.entitlementsInherit, mac.entitlements)
assert.deepEqual(read(mac.entitlements), baseline)
assert.deepEqual(read(cdm), { ...baseline, 'com.apple.security.cs.disable-library-validation': true })

async function check(type, identity) {
  const target = new MacTargetHelper({ resourceList: [], config: {}, platformSpecificBuildOptions: mac })
  const original = await target.buildSignOptions(app, { name: identity }, type, false, mac)
  const scoped = withRuntimeEntitlements(original)
  assert.deepEqual({ ...scoped, optionsForFile: original.optionsForFile }, original)
  for (const file of [
    '', 'Contents/MacOS/OpenArc', helper, executable,
    'Contents/Frameworks/OpenArc Helper (GPU).app', 'Contents/Frameworks/OpenArc Helper (Renderer).app',
    'Contents/Frameworks/OpenArc Helper (Plugin).app', 'Contents/Frameworks/OpenArc Helper (Plugin).app/Contents/MacOS/OpenArc Helper (Plugin)',
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler',
    'Contents/Frameworks/Electron Framework.framework/Versions/A/Helpers/app_shim_loader',
    'Contents/Resources/native/openarc-windows.node', helper + '/Contents/MacOS/Other',
    helper + '.backup', 'Contents/Resources/' + helper, '../Other.app/' + helper
  ]) {
    const path = join(app, file)
    const base = original.optionsForFile(path)
    const expected = identity === '-' || file === helper || file === executable ? resolve(root, cdm) : mac.entitlements
    assert.equal(base.hardenedRuntime, true)
    assert.equal(base.entitlements, mac.entitlements)
    assert.deepEqual(scoped.optionsForFile(path), { ...base, entitlements: expected }, file || productName)
  }
}

Promise.all([check('development', 'fixture'), check('distribution', 'fixture'), check('development', '-')])
  .then(() => console.log('Passed offline macOS runtime entitlement checks'))
  .catch(error => {
    console.error(error)
    process.exitCode = 1
  })
