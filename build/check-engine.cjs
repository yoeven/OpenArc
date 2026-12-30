const { readFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const { devDependencies } = require('../package.json')

const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
const { load } = builder('js-yaml')
const { electronDownload } = load(readFileSync(join(__dirname, '../electron-builder.yml'), 'utf8'))
const version = readFileSync(join(__dirname, '../node_modules/electron/dist/version'), 'utf8').trim()

if (!/^\d+\.\d+\.\d+\+wvcus$/.test(version) || devDependencies.electron !== 'github:castlabs/electron-releases#v' + version ||
    require('electron/package.json').version !== version || electronDownload?.version !== version ||
    electronDownload?.mirror !== 'https://github.com/castlabs/electron-releases/releases/download/') {
  throw Error('Expected the same castLabs Electron build in package.json, the installed runtime and electron-builder.yml')
}
console.log('Verified castLabs Electron ' + version)
