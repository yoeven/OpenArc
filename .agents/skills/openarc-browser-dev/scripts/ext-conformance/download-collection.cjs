// Evaluated by main-eval.mjs in a new disposable ext-control process.
const { app } = require('electron')
if (app.isPackaged || !['oa-isolated-test', 'use-mock-keychain', 'user-data-dir'].every(flag => app.commandLine.hasSwitch(flag))) throw Error('Expected isolated fixture')
const gc = new (require('node:inspector').Session)()
gc.connect()
globalThis.downloadCollections = 0
app.on('web-contents-created', (_event, wc) => {
  wc.once('did-finish-load', () => {
    if (wc.isDestroyed() || wc.getURL() !== 'about:blank') return
    // Let the page finish setting up its request before testing whether the owner survived.
    setImmediate(() => gc.post('HeapProfiler.collectGarbage', err => {
      if (err) throw err
      globalThis.downloadCollections++
    }))
  })
})
return true
