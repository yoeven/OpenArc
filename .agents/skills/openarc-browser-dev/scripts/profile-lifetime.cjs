// Compare live and retired profile hooks on the actual Electron emitters.
module.exports = async (req, dir) => {
  const { app, BaseWindow, webContents, session, screen } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const act = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const initial = await act('state.get')
  if (initial.profiles.length !== 1 || Object.keys(initial.tabs).length) throw Error('Start in a fresh profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const warnings = []
  const warn = w => { if (w.name === 'MaxListenersExceededWarning') warnings.push(w.type) }
  process.on('warning', warn)
  const counts = () => Object.fromEntries([[app, ['web-contents-created', 'before-quit', 'did-become-active', 'login']], [screen, ['display-added', 'display-removed', 'display-metrics-changed']], [win, ['resize', 'resized', 'blur', 'focus', 'closed']]].flatMap(([obj, events]) => events.map(event => [event, obj.listenerCount(event)])))
  const inspector = new (req('node:inspector').Session)()
  inspector.connect()
  const collect = () => new Promise((resolve, reject) => inspector.post('HeapProfiler.collectGarbage', err => err ? reject(err) : resolve()))
  const refs = []
  // A grant check runs before Electron's own listener, so order does not identify ownership.
  const events = ['extension-loaded', 'extension-unloaded']
  const handlers = ses => events.flatMap(name => ses.extensions.listeners(name))
  const nativeCallbacks = new WeakMap()
  const remember = ses => nativeCallbacks.set(ses, new Set(handlers(ses)))
  app.prependListener('session-created', remember)
  const sampleCallbacks = ses => {
    const original = nativeCallbacks.get(ses)
    if (!original) throw Error('Missed profile creation')
    for (const fn of handlers(ses)) if (!original.has(fn)) refs.push(new WeakRef(fn))
  }
  const checks = {}
  const samples = []
  const owned = new Set()
  try {
    await wait(900)
    const fresh = session.fromPartition('empty-comparison')
    const extListeners = s => handlers(s).length
    const native = extListeners(fresh)
    const baseline = counts()
    const same = c => Object.keys(baseline).every(k => baseline[k] === c[k])
    for (const size of [3, 3, 12]) {
      for (let i = 0; i < size; i++) owned.add(await act('profile.new', { name: 'Temporary ' + i }))
      const profiles = (await act('state.get')).profiles.filter(p => owned.has(p.id))
      const sessions = profiles.map(p => session.fromPartition(p.partition))
      await wait(550)
      const active = counts()
      sessions.forEach(sampleCallbacks)
      const protocols = ['openarc', 'crx']
      const activeProtocols = sessions.every(ses => protocols.every(name => ses.protocol.isProtocolHandled(name)))
      for (const id of owned) await act('profile.delete', { profileId: id })
      owned.clear()
      await wait(350)
      const retired = counts()
      const remaining = sessions.map(s => extListeners(s))
      samples.push({ active, retired, remaining })
      checks['active' + samples.length] = profiles.length === size && Object.keys(baseline).every(k => active[k] === baseline[k] || (win.eventNames().includes(k) && active[k] === baseline[k] + 1))
      checks['retired' + samples.length] = same(retired) && remaining.every(n => n === native) &&
        sessions.every(ses => handlers(ses).every(fn => nativeCallbacks.get(ses).has(fn)))
      checks['protocols' + samples.length] = activeProtocols && sessions.every(ses => protocols.every(name => !ses.protocol.isProtocolHandled(name))) &&
        protocols.every(name => shell.session.protocol.isProtocolHandled(name))
    }
    await wait(1800)
    await collect()
    await wait(150)
    await collect()
    const retained = refs.filter(ref => ref.deref()).length
    checks.collectible = refs.length > 0 && retained === 0
    checks.noWarnings = !warnings.length
    checks.defaultOnly = (await act('state.get')).profiles.length === 1
    checks.threshold = app.getMaxListeners() === 10
    if (dir) req('node:fs').writeFileSync(dir + '/after.png', await require('./capture-view.cjs')(shell))
    return { checks, callbacks: refs.length, retained, native, baseline, samples, warnings, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    inspector.disconnect()
    app.off('session-created', remember)
    process.off('warning', warn)
    for (const id of owned) await act('profile.delete', { profileId: id })
  }
}
