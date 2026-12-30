// The window's own views: HUDs share the overlay's process and come back after it dies, and the main process paints no
// full-window layer behind them. Needs a fresh window in the isolated runner.
module.exports = async (req) => {
  const { app, BaseWindow, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('user-data-dir') || !process.env.OA_TEST_WINDOW) throw Error('Requires an isolated development instance')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 120; i++) {
      const result = await read()
      if (result) return result
      await wait(60)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const all = () => webContents.getAllWebContents()
  const find = (part, id) => all().find(w => w.getURL().includes(part) && (!id || w.getURL().includes('windowId=' + id)))
  const spare = pid => all().find(w => w.getOSProcessId() === pid && ['', 'about:blank'].includes(w.getURL()))
  const shell = find('view=shell')
  const win = BaseWindow.getAllWindows().find(w => w.contentView.children.some(v => v.webContents === shell))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const checks = {}

  // What the main process rasters itself. Everything in these windows is drawn by a page or a control view.
  // A page's own debugger leaves the main process out of the dump.
  const ownLayers = async () => {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${app.commandLine.getSwitchValue('remote-debugging-port')}/json/version`)).json()
    const socket = new WebSocket(webSocketDebuggerUrl)
    const replies = new Map()
    const events = []
    const complete = Promise.withResolvers()
    socket.onmessage = ({ data }) => {
      const { id, method, params, result, error } = JSON.parse(data)
      if (method === 'Tracing.dataCollected') events.push(...params.value)
      else if (method === 'Tracing.tracingComplete') complete.resolve()
      else if (error) replies.get(id)?.reject(Error(error.message))
      else replies.get(id)?.resolve(result)
    }
    const send = (method, params) => {
      const reply = Promise.withResolvers()
      replies.set(replies.size + 1, reply)
      socket.send(JSON.stringify({ id: replies.size, method, params }))
      return reply.promise
    }
    try {
      await new Promise((resolve, reject) => Object.assign(socket, { onopen: resolve, onerror: () => reject(Error('No debugger')) }))
      await send('Tracing.start', { transferMode: 'ReportEvents', traceConfig: { includedCategories: ['disabled-by-default-memory-infra'], excludedCategories: ['*'], memoryDumpConfig: { triggers: [] } } })
      const { success } = await send('Tracing.requestMemoryDump', { levelOfDetail: 'detailed' })
      if (!success) throw Error('No memory dump')
      await send('Tracing.end')
      await complete.promise
    } finally {
      socket.close()
    }
    const dump = pid => events.filter(e => e.ph === 'v' && e.pid === pid && e.args.dumps?.allocators).at(-1)?.args.dumps.allocators
    const size = pid => parseInt(dump(pid)?.['cc/tile_memory']?.attrs?.size?.value ?? '0', 16)
    return { dumped: !!dump(process.pid), main: size(process.pid), shell: size(shell.getOSProcessId()) }
  }

  const overlay = await until('overlay', () => find('view=overlay'))
  const toast = await until('toast', () => find('hud=toast'))
  checks.toastShares = toast.getOSProcessId() === overlay.getOSProcessId()
  checks.separateShell = shell.getOSProcessId() !== overlay.getOSProcessId()
  checks.unthrottled = !toast.getBackgroundThrottling()
  checks.bridge = await until('HUD bridge', () => toast.executeJavaScript('typeof window.openarc?.invoke === "function"'))
  await until('spare HUD', () => spare(overlay.getOSProcessId()))

  const first = await invoke('tab.new', { url: 'data:text/html,<title>first</title><a href="https://example.test/">link</a>' })
  await invoke('tab.new', { url: 'data:text/html,<title>second</title>' })
  // Leaving and rejoining the window resets the corners, so go back to the first page.
  await invoke('tab.activate', { tabId: first })
  const page = await until('page', async () => {
    const id = (await invoke('state.get')).tabs[first]?.webContentsId
    return id && win.contentView.children.find(v => v.webContents?.id === id)?.getVisible() && webContents.fromId(id)
  })
  const layers = await ownLayers()
  checks.dumped = layers.dumped && layers.shell > 1024 * 1024
  checks.noMainLayer = layers.main < 1024 * 1024

  page.emit('update-target-url', {}, 'https://example.test/')
  const status = await until('status', () => find('hud=status'))
  checks.statusShares = status.getOSProcessId() === overlay.getOSProcessId()

  // The overlay may open its own spare only while the browser asks for it.
  const before = all().length
  await until('next spare', () => spare(overlay.getOSProcessId()))
  await wait(200)
  const settled = all().length
  checks.locked = await overlay.executeJavaScript(`window.open('about:blank') === null && window.open('openarc://ui/?view=shell') === null`)
  await wait(200)
  checks.nothingOpened = all().length === settled && settled >= before

  const lost = [toast.id, status.id]
  overlay.forcefullyCrashRenderer()
  await until('lost HUDs', () => lost.every(id => !webContents.fromId(id)))
  await until('restarted overlay', () => !overlay.isCrashed() && !overlay.isLoading() && spare(overlay.getOSProcessId()))
  page.emit('update-target-url', {}, 'https://example.test/again')
  const again = await until('new status', () => find('hud=status'))
  checks.recovered = await until('status after a crash', async () => win.contentView.children.some(v => v.webContents === again && v.getVisible()) &&
    (await again.executeJavaScript('document.body.innerText')).includes('again'))
  checks.sharesAfterCrash = again.getOSProcessId() === overlay.getOSProcessId()

  const windowsBefore = BaseWindow.getAllWindows()
  await invoke('command.run', { id: 'window.incognito' })
  const other = await until('private window', () => BaseWindow.getAllWindows().find(w => !windowsBefore.includes(w)))
  const privateOverlay = await until('private overlay', () => find('view=overlay', other.id))
  await until('private overlay document', () => !privateOverlay.isLoading())
  await wait(300)
  checks.privateSeparate = privateOverlay.session !== overlay.session && !spare(privateOverlay.getOSProcessId())
  const privateId = other.id
  other.close()
  await until('closed private window', () => !find('windowId=' + privateId))

  await invoke('command.run', { id: 'window.new' })
  const second = await until('second window', () => BaseWindow.getAllWindows().find(w => !windowsBefore.includes(w)))
  const secondId = second.id
  const pid = (await until('second overlay', () => find('view=overlay', secondId))).getOSProcessId()
  if (pid !== overlay.getOSProcessId()) await until('second spare', () => spare(pid))
  second.close()
  checks.closedSpare = await until('closed views', () => !find('windowId=' + secondId) && (pid === overlay.getOSProcessId() || !spare(pid)))
  return { checks, failed: Object.keys(checks).filter(name => !checks[name]) }
}
