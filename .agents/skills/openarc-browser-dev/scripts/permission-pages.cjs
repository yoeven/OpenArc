// Toggle each setting in a disposable UI session. No site or hardware requests.
module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Isolated Electron only')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length || (await state()).settings.blockedPermissions.length) throw Error('Empty profile required')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (fn, label) => {
    for (let i = 0; i < 90; i++) {
      const value = await fn()
      if (value) return value
      await wait(45)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const base = 'openarc://browser-settings/privacy/content/'
  const routes = {
    location: 'geolocation', camera: 'camera', microphone: 'microphone', notifications: 'notifications',
    localNetwork: 'local-network', loopbackNetwork: 'loopback-network', localNetworkAccess: 'local-network-access',
    localFonts: 'local-fonts', fileSystem: 'fileSystem', bluetooth: 'bluetooth', usb: 'usb', hid: 'hid', serial: 'serial',
    midi: 'midi', midiDevices: 'midiSysex', clipboard: 'clipboard-read', idleDetection: 'idle-detection',
    windowManagement: 'window-management', storageAccess: 'storage-access',
    persistentStorage: 'persistent-storage', capturedSurfaceControl: 'captured-surface-control', automaticFullscreen: 'automatic-fullscreen',
    automaticDownloads: 'automaticDownloads',
    ar: 'ar', vr: 'vr', handTracking: 'hand-tracking', paymentHandler: 'payment-handler', screenWakeLock: 'screen-wake-lock',
    backgroundSync: 'background-sync', sensors: 'sensors', protectedContent: 'mediaKeySystem'
  }
  const id = await invoke('tab.new', { url: base + 'location' })
  const page = await until(async () => webContents.fromId((await state()).tabs[id].webContentsId), 'page')
  const run = code => page.executeJavaScript(code)
  const radios = 'document.querySelectorAll("[role=radio]")'
  const checks = {}
  for (const [path, key] of Object.entries(routes)) {
    if (path !== 'location') await page.loadURL(base + path)
    await until(() => !page.isLoading() && run(radios + '.length === 2'), path)
    await run(radios + '[1].click()')
    await until(async () => (await state()).settings.blockedPermissions.includes(key), key + ' block')
    await run(radios + '[0].click()')
    await until(async () => !(await state()).settings.blockedPermissions.length, key + ' reset')
    checks[path] = await run('document.documentElement.scrollWidth <= innerWidth && !!document.body.innerText.includes("Default behavior")')
  }
  await page.loadURL(base + 'topLevelStorageAccess')
  const more = `[...document.querySelectorAll('button[aria-expanded]')].find(button => button.textContent.trim() === 'Additional permissions')`
  await until(() => !page.isLoading() && run('!!' + more), 'legacy storage route opens Site settings')
  await run(`if (${more}.getAttribute('aria-expanded') === 'false') ${more}.click()`)
  await until(() => run('document.body.innerText.includes("Embedded content")'), 'embedded storage setting')
  checks.retiredOnBehalf = await run(`${radios}.length === 0 && !document.body.innerText.includes('Embedded site data')`)
  return { checks, failed: Object.keys(checks).filter(k => !checks[k]) }
}
