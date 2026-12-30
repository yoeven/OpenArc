// Local HTTPS responses in a disposable development session. All install sheets are declined.
module.exports = async (req, dir) => {
  const { app, BaseWindow, dialog, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires a disposable instance')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const owner = BaseWindow.getAllWindows().find(win => win.contentView.children.some(view => view.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const before = await state()
  if (Object.keys(before.tabs).length || before.profiles.length !== 1) throw Error('Expected one empty profile')
  const checks = {}
  const until = async (label, check) => {
    for (let n = 0; n < 250; n++) {
      const answer = await check()
      if (answer) return answer
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const open = async url => {
    const id = await invoke('tab.new', { url })
    return until(url, async () => {
      const page = webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1)
      return page?.getURL().replace(/\/$/, '') === url && !page.isLoadingMainFrame() && page
    })
  }
  const save = async (page, name) => req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), await require('./capture-view.cjs')(page))
  const id = 'p'.repeat(32)
  const manager = await open('openarc://extensions')
  const ses = manager.session
  await until('Extensions page', () => manager.executeJavaScript('!!document.querySelector("input")'))
  const sample = await state()
  sample.extensions[before.profiles[0].id] = [{ name: 'Test extension', id, version: '1', enabled: true, icon: null, updateVersion: '2' }]
  manager.send('state', sample)
  await until('synthetic update card', () => manager.executeJavaScript('document.body.innerText.includes("Review update")'))
  checks.updateCard = await manager.executeJavaScript('document.body.innerText.includes("Version 2 needs additional permissions.") && document.documentElement.scrollWidth <= innerWidth')
  await save(manager, 'review')
  const store = 'https://chromewebstore.google.com'
  const title = 'Chrome fixture'
  const html = '<!doctype html><title>' + title + '</title><h2><span id="title">Chrome extension</span></h2><button id="add"><span>Add to Chrome</span><i></i></button><iframe src="/inner"></iframe>'
  ses.protocol.handle('https', request => new Response(request.url.endsWith('/inner') ? '<title>Child</title>' : html, { headers: { 'Content-Type': 'text/html' } }))
  const focus = owner.isFocused
  const show = dialog.showMessageBox
  try {
    const prompts = []
    const deny = async (parent, options) => {
      prompts.push({ owner: parent === owner, title: options.message, detail: options.detail, cancel: options.cancelId })
      return { response: 1, checkboxChecked: false }
    }
    dialog.showMessageBox = deny
    if (dialog.showMessageBox !== deny) throw Error('Cannot isolate store sheets')
    owner.isFocused = () => true
    const page = await open(store + '/detail/test')
    const evaluate = script => page.executeJavaScript(script)
    if (page.session !== ses || page.getTitle() !== title) throw Error('Expected the local Web Store replacement')
    checks.storeBridge = await evaluate('typeof chrome.webstorePrivate?.beginInstallWithManifest3 === "function" && typeof chrome.management?.getAll === "function"')
    checks.noPrivateGlobals = await evaluate('!window.electronWebstore && !window.electronRuntime && !window.electronManagement && !window.openarc')
    checks.topOnly = await evaluate('!window.frames[0].chrome?.webstorePrivate')
    await until('store branding', () => evaluate('document.querySelector("#add").textContent === ' + JSON.stringify('Add to ' + app.getName())))
    checks.buttonPreserved = await evaluate('!!document.querySelector("#add > i") && document.querySelector("#title").textContent === "Chrome extension"')
    const manifest = { name: 'Offline example', version: '1', manifest_version: 3, permissions: ['history'] }
    const details = { id, localizedName: manifest.name, manifest: JSON.stringify(manifest) }
    const outcome = await evaluate(`(async () => {
      const api = chrome.webstorePrivate
      const details = ` + JSON.stringify(details) + `
      let atCallback
      const status = await api.getExtensionStatus(details.id, details.manifest)
      const result = await api.beginInstallWithManifest3(details, code => {
        atCallback = [code, chrome.runtime.lastError?.message, chrome.extension.lastError?.message]
      })
      let clean
      await chrome.management.getAll(rows => {
        clean = !rows.some(row => row.id === details.id) && !chrome.runtime.lastError && !chrome.extension.lastError
      })
      return { status, result, atCallback, clean, cleared: !chrome.runtime.lastError && !chrome.extension.lastError }
    })()`)
    checks.installable = outcome.status === 'installable'
    checks.owner = prompts.length === 1 && prompts[0].owner && prompts[0].title.includes(manifest.name) && /history/i.test(prompts[0].detail) && prompts[0].cancel === 1
    checks.declined = outcome.result === 'user_cancelled' && !ses.extensions.getExtension(id)
    checks.scopedError = outcome.cleared && outcome.atCallback?.[0] === outcome.result && /canceled/i.test(outcome.atCallback[1]) && outcome.atCallback[1] === outcome.atCallback[2]
    const other = await open('https://fixture.invalid/test')
    checks.siteIsolated = await other.executeJavaScript('!window.chrome?.webstorePrivate && !window.electronWebstore && !window.electronManagement')
    checks.nextCallClean = outcome.clean
    return { outcome, prompts, checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    owner.isFocused = focus
    dialog.showMessageBox = show
    ses.protocol.unhandle('https')
  }
}
