// Exercise Chromium's permission dictionary conversion on a secure loopback origin.
// No notification is created and the Push API never subscribes to a provider.
module.exports = async req => {
  const { app, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW || globalThis.__systemAccess?.notifications !== 'granted') throw Error('Requires isolated development instance with simulated notification access')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  if (Object.keys((await invoke('state.get')).tabs).length) throw Error('Requires an empty profile')
  const http = req('node:http')
  const local = server => 'http://127.0.0.1:' + server.address().port + '/'
  const foreign = http.createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end('<!doctype html><title>Other origin</title><iframe src="' + local(server) + 'foreign-ancestor"></iframe>')
  })
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html', 'Permissions-Policy': 'microphone=(), display-capture=()' })
    response.write('<!doctype html><title>Permission descriptors</title>')
    if (request.url === '/') {
      response.write('<iframe src="/child"></iframe><iframe sandbox="allow-scripts" src="/opaque"></iframe><iframe srcdoc="test"></iframe><iframe id="changing" src="/start"></iframe>')
    }
    if (request.url === '/child') response.write('<iframe src="/nested"></iframe>')
    response.end()
  })
  await Promise.all([server, foreign].map(item => new Promise(resolve => item.listen(0, '127.0.0.1', resolve))))
  try {
    const url = local(server)
    const tabId = await invoke('tab.new', { url })
    let page
    for (let i = 0; i < 100; i++) {
      await wait(50)
      const id = (await invoke('state.get')).tabs[tabId]?.webContentsId
      page = id && webContents.fromId(id)
      if (page && page.getURL() === url && !page.isLoading()) break
    }
    if (!page || page.getURL() !== url || page.isLoading()) throw Error('Loopback page did not load')
    const set = (permission, setting) => invoke('site.setPermission', { tabId, permission, setting })
    await set('midiSysex', 'block')
    await wait(100)
    const checks = await page.executeJavaScript(`(async () => {
      const query = descriptor => navigator.permissions.query(descriptor)
      const checks = {}
      checks.isolated = !Object.hasOwn(window, Symbol.for('openarc.frame-permissions'))
      const descriptor = { name: 'notifications' }
      const read = query(descriptor)
      descriptor.name = 'microphone'
      const blocked = query(descriptor)
      descriptor.name = 'midi'
      window.reused = await read
      checks.policy = (await blocked).state === 'denied'
      checks.noDisplay = (await query({ name: 'display-capture' })).state === 'denied'
      let reads = 0
      const once = await query({
        get name() {
          if (++reads !== 1) throw Error('name read more than once')
          return 'notifications'
        }
      }).catch(() => null)
      checks.oneRead = reads === 1 && once?.state === 'prompt'
      const midi = { name: 'midi', sysex: true }
      const sysex = query(midi)
      midi.sysex = false
      checks.sysex = (await sysex).state === 'denied' && (await query(midi)).state === 'prompt'
      window.visiblePush = await query({ name: 'push', userVisibleOnly: true })
      checks.pushAlias = visiblePush.name === 'notifications'
      checks.unsupported = await query({ name: 'push', userVisibleOnly: false }).then(() => false, error => error.name === 'NotSupportedError')
      checks.invalidName = await query({ name: 'nonexistent' }).then(() => false, error => error.name === 'TypeError')
      window.events = [[], []]
      for (const [i, status] of [reused, visiblePush].entries()) status.onchange = () => events[i].push(status.state)
      return checks
    })()`)
    const samples = {}
    const changes = []
    const sampleFrame = path => {
      const frame = page.mainFrame.framesInSubtree.find(f => path === 'srcdoc' ? f.url === 'about:srcdoc' : f.url.endsWith('/' + path))
      if (!frame) throw Error('Missing frame ' + path)
      return frame.executeJavaScript(`(async () => {
        if (!window.observed) {
          window.observed = await navigator.permissions.query({ name: 'notifications' })
          window.videoPermission = await navigator.permissions.query({ name: 'camera' })
          window.audioPermission = await navigator.permissions.query({ name: 'microphone' })
          // Embedded storage wraps query even in foreign frames. Retain Blink's
          // own statuses from the same point in the permission lifecycle.
          const permissions = navigator.permissions
          const query = Object.getPrototypeOf(permissions).query
          window.nativeStatuses = await Promise.all(['notifications', 'camera', 'microphone'].map(name => query.call(permissions, { name })))
          window.changes = []
          window.mediaChanges = []
          observed.onchange = () => changes.push(observed.state)
          videoPermission.onchange = () => mediaChanges.push(videoPermission.state)
          audioPermission.onchange = () => mediaChanges.push('unexpected microphone change')
        }
        const nativeOnly = [observed, videoPermission, audioPermission].every((status, i) =>
          status instanceof PermissionStatus && !Object.hasOwn(status, 'state') &&
          status.name === nativeStatuses[i].name && status.state === nativeStatuses[i].state)
        return { direct: Notification.permission, state: observed.state, changes, nativeOnly, nativeStates: nativeStatuses.map(s => s.state), camera: videoPermission.state, microphone: audioPermission.state, mediaChanges }
      })()`)
    }
    const navigate = destination => page.executeJavaScript(`new Promise(resolve => {
      const frame = document.getElementById('changing')
      frame.onload = () => resolve(true)
      frame.src = ${JSON.stringify(destination)}
    })`)
    checks.sameOriginStart = (await sampleFrame('start')).direct === 'default'
    await navigate(local(foreign) + 'different')
    const mediaChanges = []
    for (const [label, setting, expected] of [['initial', null, 'prompt'], ['allowed', 'allow', 'granted'], ['blocked', 'block', 'denied'], ['reset', 'ask', 'prompt']]) {
      if (setting) {
        await set('notifications', setting)
        changes.push(expected)
        if (setting === 'block' || setting === 'ask') {
          await set('camera', setting)
          await set('microphone', setting)
          mediaChanges.push(expected)
        }
      }
      await wait(150)
      const result = samples[label] = await page.executeJavaScript('({ direct: Notification.permission, statuses: [reused.state, visiblePush.state], events })')
      checks[label] = result.direct === (expected === 'prompt' ? 'default' : expected) && result.statuses.every(state => state === expected)
      checks[label + 'Changes'] = result.events.every(list => list.join() === changes.join())
      for (const path of ['child', 'nested', 'srcdoc', 'opaque', 'different', 'foreign-ancestor']) {
        const frame = result[path] = await sampleFrame(path)
        if (path === 'child' || path === 'nested' || path === 'srcdoc') {
          checks[label + '.' + path] = frame.state === expected && frame.direct === result.direct && frame.changes.join() === changes.join() && frame.microphone === 'denied'
          checks[label + '.' + path + '.media'] = frame.camera === (mediaChanges.at(-1) ?? 'prompt') && frame.mediaChanges.join() === mediaChanges.join()
        } else {
          // The same-origin leaf behind a foreign ancestor can read its own
          // existing grant directly, without inheriting the top frame's bridge.
          const direct = path === 'foreign-ancestor' && setting === 'allow' ? 'granted' : 'denied'
          checks[label + '.' + path] = frame.nativeOnly && frame.direct === direct && frame.state === 'denied' &&
            frame.camera === 'denied' && frame.microphone === 'denied' && !frame.changes.length && !frame.mediaChanges.length
        }
      }
    }
    await navigate(url + 'return')
    checks.sameOriginReturn = (await sampleFrame('return')).direct === 'default'
    return { checks, samples, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
    foreign.close()
  }
}
