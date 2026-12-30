// Opt-in cold public load. No input and no permission replies.
module.exports = async (req, dir, test) => {
  const { app, webContents, BaseWindow } = req('electron')
  const wait = require('./wait-for-startup.cjs')
  const incognito = test.endsWith('-private')
  const route = test.replace(/-private$/, '')
  if (app.isPackaged || !['signup', 'login'].includes(route) || process.env.OA_TEST_WINDOW !== 'desktop' || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Isolated development instance only')
  let owner
  const view = name => webContents.getAllWebContents().find(wc => {
    const params = URL.parse(wc.getURL())?.searchParams
    return params?.get('view') === name && (!owner || params.get('windowId') === String(owner.id))
  })
  const invoke = (...args) => view('shell').executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Expected a cold profile')
  if (incognito) {
    const previous = new Set(BaseWindow.getAllWindows())
    await invoke('app.newWindow', { incognito: true })
    owner = await wait('private window', () => BaseWindow.getAllWindows().find(w => !previous.has(w) && w.isVisible()))
    await wait('private switcher', () => view('shell') && view('overlay')?.executeJavaScript('document.activeElement?.tagName === "INPUT"'))
    await invoke('overlay.close')
  }
  const overlay = view('overlay')
  await overlay.executeJavaScript(`window.observed = []
    window.openarc.on('overlay', state => {
      const p = state?.permission
      if (p && ['storage-access', 'top-level-storage-access'].includes(p.permission)) {
        window.observed.push({ permission: p.permission, google: p.origin === 'https://www.google.com', context: p.storageParent === 'https://www.context.dev' })
      }
    })
    true`)
  const url = 'https://www.context.dev/' + route
  const id = await invoke('tab.new', { url })
  const page = await wait('Context ' + route, async () => {
    const wc = webContents.fromId((await invoke('state.get')).tabs[id]?.webContentsId ?? -1)
    return wc && wc.getURL() === url && !wc.isLoadingMainFrame() && wc
  })
  if (page.session.isPersistent() === incognito) throw Error('Unexpected profile persistence')
  const evidence = { incognito, googleFrame: false, recaptcha: false, form: false, pageNotice: false }
  for (let i = 0; i < 36; i++) {
    await new Promise(resolve => setTimeout(resolve, 250))
    if (page.isDestroyed() || page.getURL() !== url) throw Error('Public form no longer visible')
    const result = await page.executeJavaScript(`({
      form: !!document.querySelector('input[type=email],input[name=email]') && !!document.querySelector('input[type=password],[type=submit]'),
      pageNotice: /Your privacy choices|Cookie preferences|Reject all/i.test(document.body.innerText)
    })`)
    evidence.form ||= result.form
    evidence.pageNotice ||= result.pageNotice
    for (const frame of page.mainFrame.framesInSubtree) {
      evidence.googleFrame ||= frame.origin === 'https://www.google.com'
      evidence.recaptcha ||= frame.origin === 'https://www.google.com' && frame.url.includes('/recaptcha/')
    }
  }
  evidence.prompts = await overlay.executeJavaScript('window.observed')
  const settings = await invoke('tab.new', { url: 'openarc://browser-settings/privacy/content/storageAccess' })
  const prefs = await wait('profile settings', async () => {
    const wc = webContents.fromId((await invoke('state.get')).tabs[settings]?.webContentsId ?? -1)
    return wc && wc.getURL().startsWith('openarc://browser-settings/') && !wc.isLoadingMainFrame() && wc
  })
  if (prefs.session !== page.session) throw Error('Settings must check the same profile')
  const persisted = (await prefs.executeJavaScript('window.openarc.invoke("browser.permissions")')).some(p => p.permission.includes('storage-access'))
  const checks = { form: evidence.form, noStoragePrompt: !evidence.prompts.length, noStorageGrant: !persisted }
  const gaps = evidence.recaptcha ? [] : ['No Google reCAPTCHA iframe loaded on the live site']
  return { samples: evidence, checks, failed: Object.keys(checks).filter(key => !checks[key]), gaps }
}
