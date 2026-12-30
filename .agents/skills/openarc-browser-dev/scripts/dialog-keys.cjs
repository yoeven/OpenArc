// Exercise native button activation via CDP. Intercept all overlay IPC before showing any synthetic request.
module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (test, name) => {
    for (let i = 0; i < 125; i++) {
      const result = await test()
      if (result) return result
      await wait(40)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const view = name => until(() => webContents.getAllWebContents().find(w => w.getURL().includes('view=' + name)), name)
  const shell = await view('shell')
  const overlay = await view('overlay')
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const ui = js => overlay.executeJavaScript(js)
  const state = await invoke('state.get')
  if (Object.keys(state.tabs).length) throw Error('Requires empty test profile')
  const tabId = await invoke('tab.new', { url: 'openarc://history/' })
  const events = []
  const checks = {}
  const samples = {}
  const cdp = (action, opts) => overlay.debugger.sendCommand(action, opts)
  const key = async (key, shift = false, autoRepeat = false) => {
    const keys = { Enter: 13, Tab: 9, Escape: 27, ' ': 32, ArrowDown: 40 }
    // rawKeyDown alone does not activate the focused button on Return.
    for (const type of [key === 'Enter' ? 'keyDown' : 'rawKeyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', {
        type, key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: keys[key], modifiers: shift ? 8 : 0,
        text: key === 'Enter' && type === 'keyDown' ? '\r' : '', autoRepeat: autoRepeat && type !== 'keyUp'
      })
    }
    await wait(35)
  }
  const tab = (back = false) => key('Tab', back)
  const focus = () => ui(`(() => {
    const el = document.activeElement
    return el.getAttribute('role') || el.title || (el.tagName === 'INPUT' ? el.type : el.innerText.split('\\n')[0])
  })()`)
  const open = async (name, options, first = 'dialog') => {
    await invoke('overlay.open', { ...options, tabId })
    await until(() => ui('!!document.querySelector("[aria-modal=true]:not([inert])")'), name)
    await wait(260)
    const tree = await cdp('Accessibility.getFullAXTree')
    const dialogs = tree.nodes.filter(n => !n.ignored && ['dialog', 'alertdialog'].includes(n.role.value))
    const active = await focus()
    samples[name] = { title: dialogs[0]?.name.value, description: dialogs[0]?.description?.value, active }
    checks[name + '.label'] = dialogs.length === 1 && !!dialogs[0].name.value
    checks[name + '.focus'] = first === active
    if (dir && ['address', 'move', 'account', 'privateCreate', 'camera'].includes(name)) {
      if (name === 'camera') await until(() => ui(`(() => {
        const el = document.querySelector('[aria-modal=true]:not([inert])')
        return el && el.getBoundingClientRect().width === el.offsetWidth && getComputedStyle(el).opacity === '1'
      })()`), 'camera settles')
      const rect = await ui(`(() => {
        const r = document.querySelector('[aria-modal=true]:not([inert])').getBoundingClientRect()
        return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
      })()`)
      checks[name + '.width'] = rect.width === ({ address: 360, move: 453, account: 360, privateCreate: 360, camera: 236 })[name]
      req('node:fs').writeFileSync(req('node:path').join(dir, name + '.png'), (await overlay.capturePage(rect)).toPNG())
    }
    events.length = 0
  }
  const end = async (name, action, values) => {
    await wait(40)
    const [event, args] = events[0] || []
    samples[name].events = events.slice()
    checks[name + '.oneResponse'] = events.length === 1 && event === action && Object.entries(values).every(([k, v]) => args?.[k] === v)
    await invoke('overlay.close')
    await until(() => ui('!document.querySelector("[aria-modal=true]:not([inert])")'), name + ' dismissed')
  }
  const ignoreHeldKeys = async name => {
    await key('Enter', false, true)
    await key('Escape', false, true)
    const ignored = await ui(`['Enter', 'Escape', ' '].every(key => !document.activeElement.dispatchEvent(
      new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key, isComposing: true })
    ))`)
    await wait(30)
    checks[name + '.repeatAndComposition'] = ignored && !events.length
  }
  const origin = 'https://example.test'
  const permission = (key, extra = {}) => ({ kind: 'permission', permission: { requestId: key, origin, permission: key, ...extra } })
  overlay.setBackgroundThrottling(false)
  overlay.debugger.attach('1.3')
  overlay.ipc.handle('action', (_, action, payload) => {
    if (action === 'fixture.test') return 'intercepted'
    events.push([action, payload])
    return null
  })
  try {
    if (await ui('window.openarc.invoke("fixture.test")') !== 'intercepted') throw Error('Cannot intercept responses')
    await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
    await cdp('Accessibility.enable')
    for (const kind of ['address', 'card']) {
      const save = kind === 'card'
      await open(kind, { kind: 'autofillSave', autofillSave: { requestId: kind, kind, update: false, host: 'example.test', lines: ['Fixture'] } })
      await key('Enter')
      await tab(save)
      checks[kind + '.target'] = await focus() === (save ? 'Save' : 'Not Now')
      await ignoreHeldKeys(kind)
      await key('Enter')
      await end(kind, 'autofill.respondSave', { requestId: kind, save })
    }

    const move = { kind: 'moveTab', spaceId: state.spaces[0].id, count: 2, moveRequestId: 'move' }
    await open('move', move, 'Move it')
    await ignoreHeldKeys('move')
    await tab(true)
    checks.moveCancelFocus = await focus() === 'Cancel'
    await key('Enter')
    await end('move', 'tab.answerMove', { requestId: 'move', ok: false })

    await open('moveCheckbox', { ...move, moveRequestId: 'another' }, 'Move it')
    await tab()
    checks.moveWrap = await focus() === 'checkbox'
    await key('Enter')
    await key(' ')
    checks.checkboxNoApproval = !events.length && await ui('document.activeElement.checked')
    await tab(true)
    await key('Enter')
    await end('moveCheckbox', 'tab.answerMove', { requestId: 'another', ok: true, dontAsk: true })

    const passkey = {
      mode: 'get', rpId: 'example.test', rpName: 'Example', origin, touchIdAvailable: true,
      candidates: [{ id: 'alpha', userName: 'Alpha' }, { id: 'beta', userName: 'Beta' }]
    }
    const ask = (requestId, extra = {}) => ({ kind: 'passkey', passkey: { ...passkey, requestId, ...extra } })
    await open('cancel', ask('cancel'))
    await tab(true)
    await tab(true)
    checks.passkeyCancelFocus = await focus() === 'Cancel'
    await key('Enter')
    await end('cancel', 'passkey.respond', { requestId: 'cancel', action: 'cancel' })

    await open('account', ask('account'))
    await key('Enter')
    await tab()
    await tab()
    await key('Enter')
    checks.selectOnly = !events.length && await focus() === 'Beta' && await ui('document.activeElement.ariaPressed === "true"')
    checks.singleAccountName = await ui('document.activeElement.innerText === "Beta"')
    await tab()
    await tab()
    await ignoreHeldKeys('account')
    await key('Enter')
    await end('account', 'passkey.respond', { requestId: 'account', action: 'approve', credentialId: 'beta' })

    await open('waiting', ask('pending', { verifying: true }))
    await tab()
    await key('Enter')
    checks.waitingNoApproval = !events.length && await ui('document.activeElement.ariaBusy === "true"')
    await invoke('overlay.open', { ...ask('pending', { error: 'Retry' }), tabId })
    await until(() => ui('!!document.querySelector("[role=alert]")'), 'retry')
    await key('Escape')
    await end('waiting', 'overlay.dismissRequest', { requestId: 'pending' })

    await open('privateCreate', ask('private', { mode: 'create', incognito: true, candidates: undefined, userName: 'Example' }))
    checks.privateWarning = !!samples.privateCreate.description?.includes('after you close all Incognito windows')
    await key('Enter')
    await tab(true)
    checks.explicitSave = await focus() === 'Save with Touch ID'
    await ignoreHeldKeys('privateCreate')
    await key('Enter')
    await end('privateCreate', 'passkey.respond', { requestId: 'private', action: 'saveInIncognito' })

    await open('camera', permission('camera'))
    checks.cameraLabel = samples.camera.title?.includes('example.test') && samples.camera.title.includes('camera')
    await tab()
    checks.cameraNotNow = await focus() === 'Not Now'
    await until(() => ui(`[...document.querySelectorAll('[aria-labelledby="site-request"]:not([inert]) button:enabled')].some(b => b.innerText.trim() === 'Allow')`), 'camera approval enabled')
    await tab(true)
    checks.cameraWrap = await focus() === 'Allow'
    await ignoreHeldKeys('camera')
    await tab()
    await key('Enter')
    await end('camera', 'permission.respond', { requestId: 'camera', allow: false, remember: true })

    await open('network', permission('local-network'))
    checks.networkDescription = !!samples.network.description?.includes('local network')
    await tab()
    await tab()
    await key('Enter')
    await end('network', 'permission.respond', { requestId: 'local-network', allow: false, remember: true })

    await open('external', permission('openExternal:mailto'))
    await tab()
    await tab()
    await key(' ')
    await tab()
    await key('Enter')
    await end('external', 'permission.respond', { requestId: 'openExternal:mailto', allow: false, remember: false })

    await open('system', permission('microphone', { system: { target: 'microphone', status: 'denied' } }))
    await tab(true)
    await tab(true)
    checks.recoveryCancel = await focus() === 'Cancel'
    await key('Enter')
    await end('system', 'permission.respond', { requestId: 'microphone', allow: false, remember: false })

    await open('device', { kind: 'deviceChooser', chooser: { requestId: 'usb', kind: 'usb', origin, devices: [{ id: 'a', name: 'USB A' }, { id: 'b', name: 'USB B' }] } }, 'Cancel')
    await tab()
    await key('ArrowDown')
    checks.deviceChoice = await focus() === 'USB B'
    await ignoreHeldKeys('device')
    await key('Enter')
    await end('device', 'device.choose', { requestId: 'usb', deviceId: 'b' })

    await open('share', {
      kind: 'screenShare', permission: { requestId: 'screen', origin, permission: 'display-capture' }, screenTypes: ['screen'],
      screenSources: [{ id: 'a', name: 'Screen A', isScreen: true }, { id: 'b', name: 'Screen B', isScreen: true }]
    }, 'tab')
    await tab()
    await key('Enter')
    checks.shareSelectOnly = !events.length && await ui('document.activeElement.ariaPressed === "true"')
    await ignoreHeldKeys('share')
    await ui('document.activeElement.addEventListener("keydown", e => e.preventDefault(), {once:true})')
    await key('Escape')
    checks.escapePrevented = !events.length
    await key('Enter')
    await end('share', 'screenShare.respond', { requestId: 'screen', sourceId: 'a' })
    return { checks, samples, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    if (overlay.debugger.isAttached()) overlay.debugger.detach()
    await invoke('overlay.close')
    overlay.ipc.removeHandler('action')
    overlay.setBackgroundThrottling(true)
  }
}
