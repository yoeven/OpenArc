// Run with the isolated regression runner. All folders, permissions and keyboard events are synthetic.
module.exports = async (req, dir) => {
  const { app, BaseWindow, dialog, ipcMain, webContents } = req('electron')
  const fs = req('node:fs')
  const { join } = req('node:path')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Start with an isolated development profile')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const window = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await invoke(shell, 'state.get')
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Expected a blank profile')
  const profileId = initial.profiles[0].id
  const checks = {}
  const bindings = {}
  const until = async (name, test) => {
    for (let i = 0; i < 120; i++) {
      const result = await test()
      if (result) {
        checks[name] = true
        return result
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw Error('Timed out checking ' + name)
  }
  const open = async (host, name) => {
    const id = await invoke(host, 'tab.new', { url: 'openarc://extensions' })
    return until(name, async () => {
      const wc = webContents.fromId((await invoke(host, 'state.get')).tabs[id]?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getURL().startsWith('openarc://extensions') && await wc.executeJavaScript('!!document.querySelector("input") || document.body.innerText.includes("Open a regular window")') && wc
    })
  }
  const page = await open(shell, 'extensions page')
  const pageId = Object.values((await invoke(shell, 'state.get')).tabs).find(tab => tab.webContentsId === page.id).id
  const run = expr => page.executeJavaScript(expr)
  const visible = value => run('document.body.innerText.includes(' + JSON.stringify(value) + ')')
  const click = async (selector, label) => {
    const button = `[...document.querySelectorAll(${JSON.stringify(selector)})].find(el => !el.disabled && (el.textContent.trim() === ${JSON.stringify(label)} || el.getAttribute('aria-label') === ${JSON.stringify(label)}))`
    await until('button ' + label, () => run('!!' + button))
    await run(`(el => (el.focus(), el.click()))(${button})`)
  }
  const snapshot = async filename => fs.writeFileSync(join(dir, filename + '.png'), await require('./capture-view.cjs')(page))
  const folders = []
  const installed = []
  const read = () => (invoke(shell, 'state.get')).then(state => state.extensions[profileId])
  const picker = dialog.showOpenDialog
  try {
    await click('button', 'Developer mode')
    for (const name of ['Journey A', 'Journey B']) {
      const folder = join(dir, name)
      folders.push(folder)
      fs.mkdirSync(folder)
      fs.writeFileSync(join(folder, 'manifest.json'), JSON.stringify({
        name, version: '1.0', manifest_version: 3, action: {}, permissions: ['storage', 'debugger', 'webNavigation', 'activeTab'], host_permissions: ['https://journey.invalid/*'],
        optional_host_permissions: ['https://*.optional.invalid/*'],
        commands: { choose: { description: 'Choose ' + name } }
      }))
      fs.writeFileSync(join(folder, 'probe.html'), '<title>Journey probe</title>')
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [folder] })
      await click('button', 'Load unpacked')
      const ext = await until(name + ' installed', async () => (await read()).find(ext => ext.name === name && ext.enabled))
      installed.push(ext)
    }
    const [a, b] = installed
    if (fs.existsSync(join(dir, 'interrupted-id'))) {
      const id = fs.readFileSync(join(dir, 'interrupted-id'), 'utf8')
      if (!/^[a-p]{32}$/.test(id)) throw Error('Invalid extension fixture')
      const folder = join(dir, 'profile', 'Profiles', 'default', 'Extensions', id)
      const entry = async () => (await read()).find(item => item.id === id)
      await until('broken managed extension listed', async () => (await entry())?.enabled === false && await visible('Interrupted install'))
      checks.failedLoadIsManaged = !(await entry()).unpacked && !page.session.extensions.getExtension(id)
      await snapshot('interrupted')
      fs.writeFileSync(join(folder, '1_0', 'missing.js'), '// restored')
      fs.writeFileSync(join(folder, '1_0', 'live.html'), '<title>Binding lifetime</title>')
      await click('button', 'Interrupted install')
      await until('repaired extension enabled', async () => (await entry())?.enabled)
      const liveId = await invoke(shell, 'tab.new', { url: 'chrome-extension://' + id + '/live.html' })
      const live = await until('live extension for sibling reload', async () => {
        const wc = webContents.fromId((await invoke(shell, 'state.get')).tabs[liveId]?.webContentsId ?? -1)
        return wc && !wc.isLoading() && wc.getTitle() === 'Binding lifetime' && wc
      })
      await live.executeJavaScript('window.beforeReload = chrome.runtime.id')
      const optional = await live.executeJavaScript('chrome.runtime.getManifest().optional_permissions')
      checks.optionalManifest = optional.length === 8
      const request = JSON.stringify({ permissions: optional })
      const checkBindings = async name => {
        const sample = await live.executeJavaScript(`(async () => {
          const result = []
          for (const api of [chrome, browser]) {
            const current = await api.tabs.getCurrent()
            const visible = await api.tabs.query({})
            result.push({
              same: beforeReload === api.runtime.id && visible.some(tab => tab.id === current.id),
              leaked: api.runtime.getManifest().optional_permissions.filter(path => {
                const [name, sub] = path.split('.')
                return (sub ? api[name]?.[sub] : api[name]) !== undefined
              }),
              granted: (await api.permissions.getAll()).permissions
            })
          }
          return result
        })()`)
        checks[name + ' tabs'] = sample.every(api => api.same)
        checks[name + ' optional APIs withheld'] = sample.every(api => !api.leaked.length && !api.granted.length)
        bindings[name] = sample
      }
      await checkBindings('before sibling change')
      await invoke(shell, 'tab.activate', { tabId: pageId })
      for (const enabled of [false, true]) {
        await click('button', 'Journey B')
        await until('sibling enabled ' + enabled, async () => (await read()).find(ext => ext.id === b.id)?.enabled === enabled)
        await checkBindings('sibling enabled ' + enabled)
      }
      await invoke(shell, 'tab.activate', { tabId: liveId })
      const approve = async () => {
        const show = dialog.showMessageBox
        const focus = window.isFocused
        try {
          window.isFocused = () => true
          const answer = async (parent, options) => ({
            response: parent === window && options.message.includes('Interrupted install') && options.cancelId === 1 ? 0 : 1,
            checkboxChecked: false
          })
          dialog.showMessageBox = answer
          if (dialog.showMessageBox !== answer) throw Error('Cannot isolate permission prompts')
          ipcMain.emit('openarc-user-gesture', { sender: live, senderFrame: live.mainFrame })
          return await live.executeJavaScript('chrome.permissions.request(' + request + ')')
        } finally {
          window.isFocused = focus
          dialog.showMessageBox = show
        }
      }
      checks.apiApproved = await approve()
      checks.apiVisible = await live.executeJavaScript(`(async () => {
        const { permissions } = await chrome.permissions.getAll()
        return [chrome, browser].every(api => api.runtime.getManifest().optional_permissions.every(path => {
          const [name, sub] = path.split('.')
          return permissions.includes(path) && typeof (sub ? api[name]?.[sub] : api[name]) === 'object'
        }))
      })()`)
      await live.executeJavaScript(`window.held = [chrome, browser].map(api => ({
        'alarms.getAll': api.alarms.getAll,
        'scripting.getRegisteredContentScripts': api.scripting.getRegisteredContentScripts,
        'storage.local.get': api.storage.local.get,
        'storage.sync.get': api.storage.sync.get,
        'system.cpu.getInfo': api.system.cpu.getInfo,
        'system.memory.getInfo': api.system.memory.getInfo,
        'offscreen.hasDocument': api.offscreen.hasDocument
      })); void 0`)
      const exercise = async (name, revoked) => {
        const results = await live.executeJavaScript(`(async () => {
          const results = []
          for (const methods of held) {
            for (const [path, call] of Object.entries(methods)) {
              try {
                await call()
                results.push([path, null])
              } catch (error) {
                results.push([path, error.message])
              }
            }
          }
          return results
        })()`)
        bindings[name] = results
        checks[name] = results.length === 14 && results.every(([path, reason]) => reason === (revoked ? "'" + path + "' is not available in this context." : null))
      }
      await exercise('saved references granted', false)
      checks.apiRemoved = await live.executeJavaScript('browser.permissions.remove(' + request + ')')
      await exercise('saved references refused', true)
      checks.callbackFailure = await live.executeJavaScript(`(async () => {
        let immediate
        const ok = await new Promise(resolve => {
          immediate = held[1]['scripting.getRegisteredContentScripts']((...args) => resolve(
            args.length === 0 && chrome.runtime.lastError?.message === "'scripting.getRegisteredContentScripts' is not available in this context."
          ))
        })
        return ok && immediate === undefined && !browser.runtime.lastError
      })()`)
      checks.apiReapproved = await approve()
      await exercise('saved references restored', false)
      await invoke(shell, 'tab.activate', { tabId: pageId })
      await invoke(shell, 'tab.close', { tabId: liveId })
      await click('button', 'Interrupted install')
      await until('managed extension disabled', async () => (await entry())?.enabled === false)
      await click('article:has([aria-label="Interrupted install"]) button', 'Remove')
      await click('dialog[open] button', 'Remove')
      await until('managed extension removed', async () => !(await entry()) && !fs.existsSync(folder))
    }
    const card = `article:has([aria-label="Journey A"])`
    const granted = () => run(`(() => {
      const row = [...document.querySelectorAll('dialog[open] h3')].find(el => el.textContent === 'Optional access granted in this profile')?.nextElementSibling
      return (row?.querySelector('span') ?? row)?.textContent
    })()`)
    await click(card + ' button', 'Details')
    await until('local permission details', () => visible('journey.invalid'))
    checks.optionalDeclared = await visible('https://*.optional.invalid/*') && await visible('temporary access') && await granted() === 'None'
    await snapshot('extension-details')
    await click('dialog[open] button', 'Done')
    await click(card + ' button', 'Remove')
    await until('cancel first', () => run('document.activeElement.textContent.trim() === "Cancel"'))
    await click('dialog[open] button', 'Cancel')
    checks.cancelKeptFiles = !!page.session.extensions.getExtension(a.id)
    await click('button', 'Journey B')
    await until('disabled B', async () => !(await read()).find(ext => ext.id === b.id)?.enabled)
    const send = page.send
    const queued = []
    const switchA = 'document.querySelector(\'button[aria-label="Journey A"]\')'
    await until('sibling switch settled', () => run(`document.querySelector('button[aria-label="Journey B"]').ariaChecked === 'false'`))
    // Hold the manager's state patch behind the action reply, then reverse the switch immediately.
    page.send = function (event, ...args) {
      if (event === 'statePatch') return queued.push(args)
      return send.call(this, event, ...args)
    }
    try {
      await click('button', 'Journey A')
      await until('disabled A', async () => !(await read()).find(ext => ext.id === a.id)?.enabled)
      await until('switch available before patch', () => run('!' + switchA + '.disabled'))
      checks.switchAfterReply = await run(switchA + '.ariaChecked') === 'false'
      await click('button', 'Journey A')
      await until('enabled A', async () => (await read()).find(ext => ext.id === a.id)?.enabled)
    } finally {
      page.send = send
      for (const args of queued) send.call(page, 'statePatch', ...args)
    }
    checks.siblingStayedOff = !page.session.extensions.getExtension(b.id)
    await click('button', 'Reload Journey A')
    await until('reload succeeded', () => run('!!document.querySelector("button[aria-label=\\"Reload Journey A\\"]:not(:disabled)") && !document.querySelector("[role=alert]")'))
    window.setSize(...window.getMinimumSize())
    await until('responsive grid', () => run('document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll("article button:not(dialog *)")].every(el => el.getBoundingClientRect().right <= innerWidth)'))
    await snapshot('extensions-compact')
    await click('button', 'Keyboard shortcuts')
    await click('button', 'Journey A — Choose Journey A')
    await until('listening', () => visible('Press a shortcut'))
    page.emit('before-input-event', { preventDefault() {} }, { type: 'keyDown', key: 'K', code: 'KeyK', control: true, alt: true, shift: true })
    await until('assigned shortcut', () => visible('⌃⌥⇧K'))
    const assignments = async () => (await invoke(page, 'extension.commands', { profileId }))[a.id]?.find(c => c.name === 'choose')?.shortcut
    await invoke(page, 'extension.reload', { profileId, id: a.id })
    checks.shortcutPersists = await assignments() === '⌃⌥⇧K'
    await click('button', 'Clear shortcut for Choose Journey A')
    await until('shortcut cleared', async () => await assignments() === '')
    await click('button', 'My extensions')
    await click('article:has([aria-label="Journey B"]) button', 'Remove')
    await click('dialog[open] button', 'Remove')
    await until('disabled removed', async () => !(await read()).some(ext => ext.id === b.id))
    checks.unpackedSourcePreserved = folders.every(folder => fs.existsSync(join(folder, 'manifest.json')))
    const probeId = await invoke(shell, 'tab.new', { url: 'chrome-extension://' + a.id + '/probe.html' })
    const probe = await until('extension probe', async () => {
      const wc = webContents.fromId((await invoke(shell, 'state.get')).tabs[probeId]?.webContentsId ?? -1)
      return wc && !wc.isLoading() && wc.getTitle() === 'Journey probe' && wc
    })
    const frames = id => probe.executeJavaScript('chrome.webNavigation.getAllFrames({tabId:' + id + '}).then(rows => rows?.length || 0)')
    const targets = () => probe.executeJavaScript('chrome.debugger.getTargets().then(list => list.map(t => t.tabId))')
    checks.ownPageVisible = await frames(probe.id) > 0 && (await targets()).includes(probe.id)
    const origin = 'https://approved.optional.invalid/*'
    const secondOrigin = 'https://second.optional.invalid/*'
    const requested = JSON.stringify({ origins: [origin] })
    const show = dialog.showMessageBox
    const focus = window.isFocused
    try {
      // The test window stays inactive. Simulate its extension click and answer only this fixture's sheet.
      window.isFocused = () => true
      const answer = async (parent, options) => {
        checks.permissionOwner = parent === window && options.message.includes('Journey A') && options.detail.includes('approved.optional.invalid') && options.cancelId === 1
        return { response: checks.permissionOwner ? 0 : 1, checkboxChecked: false }
      }
      dialog.showMessageBox = answer
      if (dialog.showMessageBox !== answer) throw Error('Cannot isolate permission prompts')
      ipcMain.emit('openarc-user-gesture', { sender: probe, senderFrame: probe.mainFrame })
      checks.optionalApproved = await probe.executeJavaScript('chrome.permissions.request(' + JSON.stringify({ origins: [origin, secondOrigin] }) + ')')
    } finally {
      window.isFocused = focus
      dialog.showMessageBox = show
    }
    await invoke(shell, 'tab.activate', { tabId: pageId })
    await click(card + ' button', 'Details')
    await until('approved site visible', async () => await granted() === origin)
    await snapshot('extension-granted')
    await click('dialog[open] button', 'Revoke ' + secondOrigin)
    await until('only selected approval removed', async () => await granted() === origin && !await visible(secondOrigin))
    await invoke(shell, 'tab.activate', { tabId: probeId })
    checks.optionalRevoke = await probe.executeJavaScript('chrome.permissions.contains(' + requested + ')') &&
      !await probe.executeJavaScript('chrome.permissions.contains(' + JSON.stringify({ origins: [secondOrigin] }) + ')')
    checks.optionalRemoved = await probe.executeJavaScript('chrome.permissions.remove(' + requested + ')')
    await invoke(shell, 'tab.activate', { tabId: pageId })
    await run('window.dispatchEvent(new Event("focus"))')
    await until('revocation visible', async () => await granted() === 'None' && await visible('https://*.optional.invalid/*'))
    await click('dialog[open] button', 'Done')
    const second = await invoke(shell, 'profile.new', { name: 'Other' })
    await invoke(shell, 'space.new', { name: 'Other', profileId: second })
    const other = await open(shell, 'second profile')
    checks.owner = await invoke(other, 'extension.list') === second && !await other.executeJavaScript('document.body.innerText.includes("Journey A")')
    await invoke(shell, 'app.newWindow', { incognito: true })
    const privateShell = await until('private shell', () => webContents.getAllWebContents().find(w => w !== shell && w.getURL().includes('view=shell') && !w.isLoading()))
    const priv = await open(privateShell, 'private extensions')
    checks.privatePage = await priv.executeJavaScript('document.body.innerText.includes("Open a regular window") && !document.querySelector("button")')
    for (const [name, target] of [['private', priv], ['foreign', other]]) {
      const rejected = await invoke(target, 'extension.remove', { profileId, id: a.id }).then(() => false, () => true)
      checks[name + ' policy'] = rejected && !!page.session.extensions.getExtension(a.id)
      checks[name + ' permissions hidden'] = await invoke(target, 'extension.details', { profileId, id: a.id }).then(() => false, () => true)
      checks[name + ' site settings blocked'] = await invoke(target, 'extension.setSiteAccess', { profileId, id: a.id, version: a.version,
        previous: { mode: 'all', sites: [] }, access: { mode: 'click', sites: [] } }).then(() => false, () => true)
      checks[name + ' site revocation blocked'] = await invoke(target, 'extension.removeSiteGrant', { profileId, id: a.id, origin }).then(() => false, () => true)
      checks[name + ' frames hidden'] = await frames(target.id) === 0
      checks[name + ' targets hidden'] = !(await targets()).includes(target.id)
    }
  } finally {
    dialog.showOpenDialog = picker
  }
  return { checks, bindings, failed: Object.keys(checks).filter(key => !checks[key]) }
}
