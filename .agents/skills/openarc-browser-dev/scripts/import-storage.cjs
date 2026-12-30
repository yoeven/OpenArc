// Real Settings and browser storage in separate profiles, with a synthetic HTTPS site and native dialogs stubbed.
module.exports = async (req, dir) => {
  const { app, BrowserWindow, dialog, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !['oa-isolated-test', 'user-data-dir', 'use-mock-keychain'].every(key => app.commandLine.hasSwitch(key))) throw Error('Requires an isolated development instance')
  const fs = req('node:fs')
  const path = req('node:path')
  const shell = webContents.getAllWebContents().find(page => page.getURL().includes('view=shell'))
  const invoke = (page, ...args) => page.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const state = () => act('state.get')
  const initial = await state()
  if (Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires a clean profile')
  const checks = {}
  const until = async (test, label, tries = 120) => {
    for (let i = 0; i < tries; i++) {
      const value = await test()
      if (value) return value
      await new Promise(resolve => setTimeout(resolve, 40))
    }
    throw Error('Timed out waiting for ' + label)
  }
  const open = async (url, spaceId) => {
    const id = await act('tab.new', { url, spaceId })
    const page = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1), 'tab')
    // The first page in a new profile waits up to five seconds for the default content blocker.
    await until(() => page.getURL() === url && !page.isLoading(), url, 300)
    return { id, page }
  }
  const origin = 'https://display.test'
  const storage = path.join(dir, 'display.json')
  const unused = path.join(dir, 'unused.json')
  const absent = path.join(dir, 'absent.json')
  const file = (path, origin, preferences, extras) => fs.writeFileSync(path, JSON.stringify({ format: 'openarc-site-appearance', version: extras ? 2 : 1, origin, preferences, ...extras }), { flag: 'wx' })
  file(storage, origin, { theme: 'dark', language: 'en-GB', darkMode: 'true' }, {
    sessionPreferences: { mode: 'sepia' },
    idbKeyval: { layout: 'tiles', theme: 'light' },
    localForage: { density: 'cozy' },
    themeCookie: 'light'
  })
  file(unused, 'https://later.test', { layout: 'grid' })
  file(absent, 'https://absent.test', {}, { idbKeyval: { theme: 'light' }, themeCookie: 'system' })
  function preferences(name, store, seed) {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(name)
      request.onerror = () => reject(request.error)
      request.onupgradeneeded = () => {
        if (seed) request.result.createObjectStore(store)
        else request.transaction.abort()
      }
      request.onsuccess = () => {
        const db = request.result
        const tx = db.transaction(store, seed ? 'readwrite' : 'readonly')
        const area = tx.objectStore(store)
        if (seed) for (const [key, value] of Object.entries(seed)) area.put(value, key)
        const keys = area.getAllKeys()
        const values = area.getAll()
        tx.oncomplete = () => {
          db.close()
          resolve(Object.fromEntries(keys.result.map((key, i) => [key, values.result[i]])))
        }
        tx.onabort = () => {
          db.close()
          reject(tx.error)
        }
      }
    })
  }
  const stores = (page, seed) => page.executeJavaScript('Promise.all([' + [
    ['keyval-store', 'keyval', seed ? { theme: 'dark', other: 'stay' } : null],
    ['localforage', 'keyvaluepairs', seed ? {} : null]
  ].map(args => '(' + preferences.toString() + ')(...' + JSON.stringify(args) + ')').join(',') + '])')
  const sessions = new Set()
  const visited = []
  const attach = ses => {
    if (sessions.has(ses)) return
    sessions.add(ses)
    ses.protocol.handle('https', request => {
      const url = new URL(request.url)
      if (url.pathname === '/favicon.ico') return new Response(null, { status: 204 })
      visited.push(url.origin)
      return new Response('<!doctype html><meta charset=utf-8><title>Local display fixture</title><script>window.temporary=sessionStorage.getItem("mode");window.initial=[localStorage.getItem("theme"),localStorage.getItem("language"),localStorage.getItem("darkMode"),localStorage.getItem("layout")]</script>', { headers: { 'Content-Type': 'text/html' } })
    })
  }
  const choice = dialog.showOpenDialog
  const prompt = dialog.showMessageBox
  let sheet
  const prompts = []
  let selections = 0
  dialog.showMessageBox = async (parent, opts) => {
    if (!opts?.message?.includes('display settings')) throw Error('Unexpected request for confirmation')
    prompts.push({ parent, ...opts })
    return { response: opts.buttons.includes('Get Exporter…') ? 0 : 1 }
  }
  dialog.showOpenDialog = async (parent, opts) => {
    if (!opts.filters?.some(f => f.extensions.includes('json'))) throw Error('Unexpected file picker')
    selections++
    return { canceled: false, filePaths: [storage, unused, absent] }
  }
  try {
    if (choice === dialog.showOpenDialog || prompt === dialog.showMessageBox) throw Error('Could not intercept native dialogs')
    const home = initial.spaces[0].id
    await act('settings.update', { onboarded: true, searchSuggestions: false })
    const base = await open('about:blank', home)
    attach(base.page.session)
    const second = await act('profile.new', { name: 'Import work' })
    const space = await act('space.new', { name: 'Import space', profileId: second })
    const settings = 'openarc://browser-settings/people/importData'
    const { id, page } = await open(settings, space)
    attach(page.session)
    checks.separate = page.session !== base.page.session
    const ready = '[...document.querySelectorAll("[data-site-import]")].some(el => !el.disabled)'
    await until(() => page.executeJavaScript(ready), 'site data control')
    for (const action of ['passwords.import', 'passwords.exportOne']) {
      checks[action + 'Removed'] = await invoke(page, action, { profileId: second, id: 'fixture' })
        .then(() => false, error => String(error).includes('Unknown action ' + action))
    }
    checks.profileGuard = !!(await invoke(page, 'app.importAppearance', { profileId: initial.profiles[0].id })).error && !prompts.length
    const existing = await open(origin + '/before', space)
    await existing.page.executeJavaScript('localStorage.setItem("theme","light")')
    await stores(existing.page, true)
    const untouched = await open('https://absent.test/before', space)
    await untouched.page.executeJavaScript('cookieStore.set({name:"theme",value:"dark",path:"/",sameSite:"strict"})')
    await act('tab.activate', { tabId: id })
    await until(() => page.executeJavaScript('document.visibilityState === "visible"'), 'settings visible')
    visited.length = 0
    await page.executeJavaScript('document.querySelector("[data-site-import]").click()')
    await until(() => page.executeJavaScript('document.body.innerText.includes("Added 11 site settings") && document.body.innerText.includes("first matching tab")'), 'import summary')
    checks.review = prompts.length === 2 && prompts[1].message.includes('Import work') && [origin, 'https://later.test'].every(o => prompts[1].detail.includes(o)) && selections === 1
    checks.noBrowsing = !visited.length
    const shows = async name => (await invoke(page, 'browser.sites')).some(r => r.domain === name)
    checks.visibleInSettings = await shows('later.test')
    await invoke(page, 'browser.deleteSite', { domain: 'later.test' })
    checks.cleared = !await shows('later.test')
    const get = async (url, target) => {
      const next = await open(url, target)
      return next.page.executeJavaScript('window.initial')
    }
    const empty = row => row?.length === 4 && row.every(x => x === null)
    checks.unrelated = empty(await get('https://sub.display.test/elsewhere', space))
    checks.port = empty(await get(origin + ':8443/elsewhere', space))
    checks.deleted = empty(await get('https://later.test/check', space))
    checks.otherProfile = empty(await get(origin + '/separate', home))
    const { page: first } = await open(origin + '/load', space)
    const restored = await first.executeJavaScript('window.initial')
    checks.beforePage = JSON.stringify(restored) === JSON.stringify(['light', 'en-GB', 'true', null])
    checks.temporary = await first.executeJavaScript('window.temporary === "sepia" && localStorage.getItem("mode") === null')
    await until(async () => {
      const [kv, forage] = await stores(first, false)
      return kv.layout === 'tiles' && forage.density === 'cozy'
    }, 'database display settings')
    const [kv, forage] = await stores(first, false)
    checks.existingDatabase = kv.theme === 'dark' && kv.other === 'stay' && Object.keys(kv).length === 3 && Object.keys(forage).length === 1
    checks.newTheme = await first.executeJavaScript('cookieStore.get("theme").then(t => t?.value === "light" && t.secure && t.sameSite === "strict" && t.path === "/" && t.expires === null)')
    const next = await open(origin + '/other-tab', space)
    checks.temporaryOnce = await next.page.executeJavaScript('window.temporary === null')
    checks.otherTab = await existing.page.executeJavaScript('sessionStorage.getItem("mode") === null')
    const { page: missing } = await open('https://absent.test/after', space)
    await missing.executeJavaScript('new Promise(resolve => setTimeout(resolve, 150))')
    checks.noDatabaseCreated = await missing.executeJavaScript('indexedDB.databases().then(rows => !rows.length)')
    checks.existingTheme = await missing.executeJavaScript('cookieStore.get("theme").then(t => t?.value === "dark")')
    await existing.page.executeJavaScript('localStorage.removeItem("language")')
    checks.once = (await get(origin + '/revisit', space))?.[1] === null
    await act('settings.open', { section: 'import' })
    sheet = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().startsWith('openarc://settings/')), 'standalone settings')
    const selected = `document.querySelector('select[aria-label="Import destination"]')?.value`
    await until(() => sheet.webContents.executeJavaScript(ready), 'standalone import')
    checks.standaloneProfile = await sheet.webContents.executeJavaScript(selected) === second
    await sheet.webContents.executeJavaScript('document.querySelector("[data-site-import]").click()')
    await until(() => prompts.length === 4, 'settings prompts')
    checks.dialogOwner = prompts.slice(-2).every(row => row.parent === sheet) && prompts[3].message.includes('Import work')
    checks.dataNotInState = !JSON.stringify(await state()).includes('openarc-site-appearance')
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    if (sheet && !sheet.isDestroyed()) sheet.destroy()
    dialog.showOpenDialog = choice
    dialog.showMessageBox = prompt
    for (const ses of sessions) ses.protocol.unhandle('https')
  }
}
