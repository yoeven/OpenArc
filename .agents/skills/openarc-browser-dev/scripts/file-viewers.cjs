// Generated files only. Exercise the address handler and let Chromium choose the viewer.
const waitForStartup = require('./wait-for-startup.cjs')

module.exports = async (req, dir) => {
  const { app, webContents } = req('electron')
  const fs = req('node:fs')
  const { join } = req('node:path')
  const { pathToFileURL } = req('node:url')
  if (!dir || app.isPackaged || !globalThis.__prompts || !process.env.OA_TEST_WINDOW || !['user-data-dir', 'oa-isolated-test', 'use-mock-keychain'].every(k => app.commandLine.hasSwitch(k))) throw Error('Use the isolated runner')
  const shell = webContents.getAllWebContents().find(wc => wc.getURL().includes('view=shell'))
  const act = (host, ...args) => host.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = (host = shell) => act(host, 'state.get')
  const initial = await state()
  if (!shell.isAudioMuted() || Object.keys(initial.tabs).length || initial.downloads.length) throw Error('Requires a blank, muted test window')
  await act(shell, 'settings.update', { autoPip: false })
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, what) => {
    const end = Date.now() + 5000
    do {
      const value = await read()
      if (value) return value
      await wait(30)
    } while (Date.now() < end)
    throw Error('Timed out waiting for ' + what)
  }
  const checks = {}
  const observed = {}
  const listeners = new Map()
  const restoreDownloads = session => {
    session.removeAllListeners('will-download')
    for (const fn of listeners.get(session)) session.on('will-download', fn)
    listeners.delete(session)
  }
  const downloads = []
  const folder = fs.mkdtempSync(join(dir, 'file samples #'))
  const files = new Map()
  const routes = new Map()
  const add = (name, mime, data, view, attachment = false) => {
    const bytes = Buffer.from(data)
    fs.writeFileSync(join(folder, name), bytes)
    files.set(name, { mime, bytes, view, attachment })
    routes.set('/' + encodeURIComponent(name), files.get(name))
  }
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/start') return response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>File tests</title><p>Start</p>')
    const file = routes.get(request.url)
    if (!file) return response.writeHead(404).end()
    const headers = { 'Content-Type': file.mime, 'Content-Length': file.bytes.length, 'X-Content-Type-Options': 'nosniff' }
    if (file.attachment) headers['Content-Disposition'] = 'attachment; filename="chosen name.txt"'
    response.writeHead(200, headers).end(file.bytes)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + server.address().port + '/'
  const start = base + 'start'
  const open = async host => {
    const tabId = await act(host, 'tab.new', { url: start })
    const wc = await waitForStartup('file viewer', async () => {
      const page = webContents.fromId((await state(host)).tabs[tabId]?.webContentsId ?? -1)
      return page && page.getURL() === start && !page.isLoading() && page
    })
    wc.setBackgroundThrottling(false)
    const session = wc.session
    if (listeners.has(session)) throw Error('Expected a separate session')
    listeners.set(session, session.rawListeners('will-download'))
    session.removeAllListeners('will-download')
    session.on('will-download', (event, item, source) => {
      event.preventDefault()
      downloads.push({ url: item.getURL(), name: item.getFilename(), source })
    })
    return { host, wc, tabId }
  }
  const imagePoint = (wc, label, fullSize) => until(() => wc.executeJavaScript(`(() => {
    const image = document.images[0]
    if (!image?.complete || !image.clientWidth || !image.clientHeight) return
    if (${fullSize} ? image.clientWidth !== image.naturalWidth : image.clientWidth >= image.naturalWidth) return
    const box = image.getBoundingClientRect()
    const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2
    const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2
    if (document.elementFromPoint(x, y) === image) return { x, y }
  })()`), label + (fullSize ? ' full-size image' : ' fitted image'))
  const toggle = async (wc, kind, label) => {
    const dev = wc.debugger
    dev.attach('1.3')
    try {
      let rect
      if (kind === 'json') {
        const { nodes } = await dev.sendCommand('Accessibility.getFullAXTree')
        const option = nodes.find(n => n.role?.value === 'checkbox')
        if (!option) return false
        const { model } = await dev.sendCommand('DOM.getBoxModel', { backendNodeId: option.backendDOMNodeId })
        rect = { x: (model.border[0] + model.border[4]) / 2, y: (model.border[1] + model.border[5]) / 2 }
      } else {
        // A completed navigation can precede the image viewer's first composited frame.
        await imagePoint(wc, label, false)
        fs.writeFileSync(join(dir, label + '-fit.png'), await require('./capture-view.cjs')(wc))
        rect = await imagePoint(wc, label, false)
      }
      for (const value of [true, false]) {
        await dev.sendCommand('Input.dispatchMouseEvent', { ...rect, type: 'mouseMoved' })
        for (const type of ['mousePressed', 'mouseReleased']) await dev.sendCommand('Input.dispatchMouseEvent', { ...rect, type, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
        if (kind === 'raster') rect = await imagePoint(wc, label, value)
        else await until(async () => (await wc.executeJavaScript('document.querySelector("pre").textContent.includes(String.fromCharCode(10))')) === value, label + ' toggle ' + value)
      }
      return true
    } finally {
      dev.detach()
    }
  }
  const view = async ({ host, wc, tabId }, name, mode) => {
    const path = join(folder, name)
    const remote = mode === 'web' || mode === 'incognito'
    const url = remote ? base + encodeURIComponent(name) : pathToFileURL(path).href
    const file = files.get(name)
    const webDownload = file.view === 'archive' || file.mime === 'application/octet-stream'
    const kind = remote && webDownload ? 'download' : file.view
    const label = mode + '.' + (file.attachment ? 'attachment' : name.split('.').at(-1))
    const before = wc.navigationHistory.getActiveIndex()
    const offset = downloads.length
    await act(host, 'tab.navigate', { tabId, input: mode === 'path' ? path : url })
    await until(() => downloads.length > offset || wc.getURL() === url && !wc.isLoading(), label)
    if (downloads.length > offset) {
      const item = downloads[offset]
      observed[label] = 'download'
      checks[label + '.download'] = kind === 'download' && item.source === wc && item.url === url && item.name === (file.attachment ? 'chosen name.txt' : name)
      checks[label + '.retained'] = wc.getURL() === start && wc.navigationHistory.getActiveIndex() === before && (await state(host)).tabs[tabId].url === start
      return
    }
    if (kind === 'archive') {
      // MHTML runs in a sandbox. Inspect the rendered tree without injecting a script.
      wc.debugger.attach('1.3')
      try {
        const { frameTree } = await wc.debugger.sendCommand('Page.getFrameTree')
        const { root } = await wc.debugger.sendCommand('DOM.getDocument')
        const { outerHTML } = await wc.debugger.sendCommand('DOM.getOuterHTML', { nodeId: root.nodeId })
        observed[label] = frameTree.frame.mimeType
        checks[label + '.document'] = observed[label] === 'text/html' && outerHTML.includes('<p>Start</p>')
      } finally {
        wc.debugger.detach()
      }
      await back(host, wc, tabId, label, before)
      return
    }
    const result = await wc.executeJavaScript(`(async () => {
      const image = document.querySelector('img')
      const media = document.querySelector('video,audio')
      const root = document.documentElement
      const sample = { mime:document.contentType, isolated:typeof process === 'undefined' && typeof require === 'undefined' && typeof window.openarc === 'undefined' }
      if (image) sample.size = [image.naturalWidth,image.naturalHeight]
      if (root.localName === 'svg') sample.size = [root.width.baseVal.value,root.height.baseVal.value]
      if (media) {
        media.muted = true
        sample.controls = media.controls
        await new Promise(resolve => {
          const timer = setTimeout(resolve, 3000)
          media.ontimeupdate = () => {
            if (media.currentTime > 0) {
              clearTimeout(timer)
              resolve()
            }
          }
          media.play().catch(() => resolve())
        })
        sample.played = media.currentTime > 0 && !media.error
        if (media.videoWidth) sample.size = [media.videoWidth,media.videoHeight]
        media.pause()
      }
      sample.plain = window.example === undefined && document.querySelector('pre')?.textContent
      sample.heading = document.querySelector('h1')?.textContent
      sample.tree = document.querySelector('#webkit-xml-viewer-source-xml example')?.textContent
      return sample
    })()`)
    observed[label] = result.mime
    checks[label + '.isolated'] = result.isolated
    const localMime = { 'sample.xml': 'text/xml', 'sample.ico': 'image/vnd.microsoft.icon', 'sample.m4a': 'audio/x-m4a', 'sample.eye': 'text/plain', 'sample.pts': 'text/plain' }
    checks[label + '.mime'] = result.mime === (mode === 'file' ? localMime[name] ?? file.mime : file.mime)
    checks[label + '.url'] = (await state(host)).tabs[tabId].url === url
    const sizes = { 'sample.png': '3072,1728', 'sample.gif': '1,1', 'sample.ico': '64,64' }
    if (kind === 'raster' || kind === 'svg') checks[label + '.size'] = result.size?.join() === (sizes[name] ?? '64,48')
    else if (kind === 'video' || kind === 'audio') checks[label + '.playback'] = result.controls && result.played && (kind === 'audio' || result.size?.join() === '64,48')
    else if (kind === 'html') checks[label + '.heading'] = result.heading === 'Example'
    else if (kind === 'xml') checks[label + '.tree'] = result.tree === 'Example'
    else if (kind === 'plain' || kind === 'json') checks[label + '.source'] = result.plain === file.bytes.toString()
    else throw Error('Download opened as a document for ' + label)
    if (kind === 'json') checks[label + '.formatting'] = await toggle(wc, kind, label)
    if (name === 'sample.png') checks[label + '.zoom'] = await toggle(wc, kind, label)
    if (mode === 'web' && ['sample.json', 'sample.xml', 'sample.webm'].includes(name)) fs.writeFileSync(join(dir, name + '.png'), await require('./capture-view.cjs')(wc))
    await back(host, wc, tabId, label, before)
  }
  const back = async (host, wc, tabId, label, before) => {
    await act(host, 'tab.back', { tabId })
    await until(() => wc.getURL() === start && !wc.isLoading(), label + ' Back')
    checks[label + '.back'] = wc.navigationHistory.getActiveIndex() === before && wc.navigationHistory.canGoForward()
  }
  try {
    const page = await open(shell)
    const media = await page.wc.executeJavaScript(`(async () => {
      const canvas = document.createElement('canvas')
      canvas.width = 64
      canvas.height = 48
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#2889d9'
      ctx.fillRect(0, 0, 64, 48)
      const output = {}
      for (const type of ['jpeg', 'webp']) output[type] = canvas.toDataURL('image/' + type).split(',')[1]
      const wide = document.createElement('canvas')
      wide.width = 3072
      wide.height = 1728
      wide.getContext('2d').drawImage(canvas, 0, 0, wide.width, wide.height)
      output.png = wide.toDataURL().split(',')[1]
      return output
    })()`)
    for (const [format, extension] of [['png', 'png'], ['jpeg', 'jpg'], ['webp', 'webp']]) add('sample.' + extension, 'image/' + format, Buffer.from(media[format], 'base64'), 'raster')
    add('sample.gif', 'image/gif', Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex'), 'raster')
    add('sample.svg', 'image/svg+xml', '<svg width="64" height="48" xmlns="http://www.w3.org/2000/svg"><rect width="64" height="48" fill="#9886ef"/></svg>', 'svg')
    const generated = {
      bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif',
      webm: 'video/webm', mp4: 'video/mp4',
      wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg'
    }
    for (const [extension, mime] of Object.entries(generated)) {
      const name = 'sample.' + extension
      add(name, mime, fs.readFileSync(join(dir, name)), mime.startsWith('image/') ? 'raster' : mime.split('/')[0])
    }
    await page.wc.savePage(join(dir, 'sample.mhtml'), 'MHTML')
    add('sample.mhtml', 'multipart/related', fs.readFileSync(join(dir, 'sample.mhtml')), 'archive')
    add('sample.html', 'text/html', '<!doctype html><title>Example</title><h1>Example</h1>', 'html')
    add('sample.xml', 'application/xml', '<?xml version="1.0"?><example>Example</example>', 'xml')
    add('sample.json', 'application/json', '{"file":"Example","items":[1,2]}', 'json')
    add('sample.md', 'text/markdown', '# Example\n\n**Title**', 'plain')
    add('sample.js', 'text/javascript', 'window.example = true', 'plain')
    add('sample.css', 'text/css', 'body { color: blue }', 'plain')
    add('résumé #1.txt', 'text/plain', '<script>window.example = true</script>', 'plain')
    add('sample.csv', 'text/csv', 'key,value\nfile,Example', 'download')
    add('sample.bin', 'application/octet-stream', Buffer.from([0, 11, 19, 67, 1, 255]), 'download')
    add('sample.zip', 'application/zip', Buffer.concat([Buffer.from([0x50, 0x4b, 5, 6]), Buffer.alloc(18)]), 'download')
    const stripes = Buffer.alloc(384 * 286, Buffer.from([0, 64, 128, 255]))
    add('sample.pgm', 'image/x-portable-graymap', Buffer.concat([Buffer.from('P5\n384 286\n255\n'), stripes]), 'download')
    add('sample.eye', 'application/octet-stream', '# left_x left_y right_x right_y\n50 70 150 70', 'plain')
    add('sample.pts', 'application/octet-stream', 'version: 1\nn_points: 2\n{\n50 70\n150 70\n}', 'plain')
    for (const name of files.keys()) {
      await view(page, name, 'web')
      await view(page, name, 'file')
    }
    add('save.txt', 'text/plain', 'saved', 'download', true)
    await view(page, 'save.txt', 'web')
    await view(page, 'résumé #1.txt', 'path')
    const before = new Set(webContents.getAllWebContents())
    await act(shell, 'command.run', { id: 'window.incognito' })
    const privateShell = await until(() => webContents.getAllWebContents().find(w => !before.has(w) && w.getURL().includes('view=shell') && !w.isLoading()), 'Incognito window')
    const privatePage = await open(privateShell)
    add('private-only.txt', 'text/plain', 'Private viewer', 'plain')
    await view(privatePage, 'private-only.txt', 'incognito')
    await view(privatePage, 'sample.bin', 'incognito')
    await view(privatePage, 'sample.eye', 'incognito')
    const history = await act(shell, 'history.list', {})
    checks.privateHistory = !privatePage.wc.session.isPersistent() && history.some(h => h.url === base + 'sample.png') && !history.some(h => h.url === base + 'private-only.txt')
    checks.privateState = !(await state()).tabs[privatePage.tabId] && !(await state()).downloads.length && !(await state(privateShell)).downloads.length
    // File → Open creates a new tab. Exercise the real download handler with an unsupported local file.
    restoreDownloads(page.wc.session)
    await act(shell, 'settings.update', { downloadPath: dir, askWhereToSave: false })
    const csv = pathToFileURL(join(folder, 'sample.csv')).href
    const fresh = await act(shell, 'tab.new', { url: csv })
    const saved = await until(async () => (await state()).downloads.find(d => d.url === csv && d.state === 'completed'), 'local CSV download')
    checks.localDownload = saved.savePath === join(dir, 'sample.csv') && fs.readFileSync(saved.savePath).equals(files.get('sample.csv').bytes)
    await until(async () => !(await state()).tabs[fresh], 'fresh local download tab removed')
    const returned = await state()
    const win = Object.values(returned.windows).find(w => w.kind === 'main')
    checks.localReturn = win.focusedTabId === page.tabId && returned.tabs[page.tabId]?.webContentsId === page.wc.id && page.wc.getURL() === start
    checks.localNoReplay = !win.mru.includes(fresh) && !returned.archive.some(a => a.url === csv)
    return { checks, observed, failed: Object.keys(checks).filter(k => !checks[k]) }
  } finally {
    for (const session of listeners.keys()) restoreDownloads(session)
    server.close()
    server.closeAllConnections()
    fs.rmSync(folder, { recursive: true, force: true })
  }
}

// Prepare generated media before launching Electron, where the user's command search path is unavailable.
module.exports.prepare = async (dir, env, run) => {
  const { join } = require('node:path')
  const sample = extension => join(dir, 'sample.' + extension)
  const input = source => ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', source]
  await run('ffmpeg', [
    ...input('testsrc2=size=64x48:rate=15'),
    '-t', '1', '-c:v', 'libx264', '-crf', '30', '-an', '-movflags', '+faststart', sample('mp4'),
    '-t', '1', '-c:v', 'libvpx', '-an', sample('webm'),
    '-frames:v', '1', sample('bmp'),
    '-frames:v', '1', '-vf', 'scale=64:64', '-pix_fmt', 'bgra', sample('ico'),
    '-frames:v', '1', '-c:v', 'libsvtav1', '-preset', '12', '-svtav1-params', 'lp=1', sample('avif')
  ], env)
  const audio = { m4a: 'aac', mp3: 'libmp3lame', ogg: 'libopus', opus: 'libopus', flac: 'flac', wav: 'pcm_s16le' }
  await run('ffmpeg', [
    ...input('anullsrc=channel_layout=mono:sample_rate=24000'),
    ...Object.entries(audio).flatMap(([ext, codec]) => ['-t', '1', '-c:a', codec, sample(ext)])
  ], env)
}
