const { checkVmpClient, fuses, runVmp, verifyFuses, vmpRequired } = require('./vmp-verify.cjs')
const { join } = require('node:path')
const { checkApp } = require('./privacy.cjs')

// Electron's framework bytes must be final before EVS signs them. Never relax
// file URL privileges or any other fuse to obtain a service signature.
async function preparePackage(context, sign, readFuses) {
  const app = join(context.appOutDir, context.packager.appInfo.productFilename + '.app')
  if (context.electronPlatformName === 'darwin') checkApp(app)
  await context.packager.addElectronFuses(context, { ...fuses })
  if (!sign || !['darwin', 'win32'].includes(context.electronPlatformName)) return
  if (context.electronPlatformName === 'darwin') await verifyFuses(app, readFuses)
  sign('sign-pkg', context.appOutDir)
  sign('verify-pkg', context.appOutDir)
}

exports.preparePackage = preparePackage
async function afterPack(context, sign) {
  await require('./notices.cjs').installNotices(context)
  await preparePackage(context, sign)
}

exports.default = context => {
  const required = vmpRequired()
  if (required) checkVmpClient()
  return afterPack(context, required ? runVmp : null)
}
exports.standalone = context => afterPack(context, null)
