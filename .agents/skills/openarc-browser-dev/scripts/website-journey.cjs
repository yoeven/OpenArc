// Real page APIs on a disposable loopback origin. No native clipboard, file picker or external requests.
module.exports = async (req, dir) => {
  const { app, webContents, ipcMain } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Use an isolated development instance')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  if (Object.keys((await state()).tabs).length) throw Error('Requires a fresh profile')
  const checks = {}
  const errors = {}
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const until = async (read, label) => {
    for (let i = 0; i < 130; i++) {
      const value = await read()
      if (value) return value
      await wait(40)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const server = req('node:http').createServer((request, res) => {
    const send = (type, body) => res.writeHead(200, { 'Content-Type': type + ';charset=utf-8', 'Cache-Control': 'no-store' }).end(body)
    if (request.url === '/events') return send('text/event-stream', 'id: 1\ndata: ready\n\n')
    if (request.url === '/asset') return send('text/plain', 'downloaded')
    if (request.url === '/sw.js') return send('text/javascript', `
      self.addEventListener('activate', event => event.waitUntil(clients.claim()))
      self.addEventListener('fetch', event => {
        if (new URL(event.request.url).pathname === '/offline') event.respondWith(new Response('intercepted'))
      })`)
    if (request.url === '/shared.js') return send('text/javascript', `
      onconnect = event => {
        const port = event.ports[0]
        port.onmessage = ({ data }) => port.postMessage(data.toUpperCase())
      }`)
    if (request.url === '/module.js') return send('text/javascript', 'export default 43')
    if (request.url === '/preview') return send('text/html', '<title>Preview</title><p>Preview</p>')
    if (request.url !== '/') return res.writeHead(404).end()
    return send('text/html', `<!doctype html><meta charset="utf-8"><title>Page interactions</title>
      <style>
        body{margin:0;min-height:1800px;font:15px system-ui}
        header{display:flex;height:36px;gap:8px}
        header>*{width:95px;background:#ddd}
        section{padding:14px}
        dialog,[popover]{width:260px;height:160px;overflow:auto;overscroll-behavior:contain}
        article{height:800px;background:linear-gradient(white,slateblue)}
      </style>
      <header><div id="blank"></div><div id="component"></div><div contenteditable="plaintext-only">Edit here</div><div draggable="true">Drag here</div><div role="slider" tabindex="0">Slide here</div></header>
      <section>
        <button id="open">Show dialog</button>
        <button id="toggle" popovertarget="card">Show popover</button>
        <button id="activate">Activation</button>
        <a href="/preview" id="regular">Peek</a>
        <div id="shadow"></div>
        <dialog><form method="dialog"><button autofocus value="done">Done</button></form><article>Scroll this dialog</article></dialog>
        <div popover id="card"><article>Scroll this popover</article></div>
        <form id="entry"><input name="query" required><button name="mode" value="search">Submit</button></form>
        <p id="sample">Selectable test text.</p>
      </section>
      <script>
        const byId = id => document.getElementById(id)
        byId('component').attachShadow({ mode: 'open' }).innerHTML = '<button style="width:100%;height:100%">Button</button>'
        byId('shadow').attachShadow({ mode: 'open' }).innerHTML = '<a style="display:inline-block;padding:10px" href="/preview"><span>Preview this page</span></a>'
        byId('open').onclick = () => document.querySelector('dialog').showModal()
        byId('activate').onclick = e => window.activation = [e.isTrusted, navigator.userActivation.isActive, navigator.userActivation.hasBeenActive]
        byId('entry').onsubmit = e => {
          e.preventDefault()
          window.submission = Array.from(new FormData(e.target, e.submitter))
        }
        // Keep a missed Shift-click in the test page instead of following the link.
        window.addEventListener('click', e => { if (e.shiftKey) e.preventDefault() })
      </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  let page
  let drags = 0
  const count = event => { if (event.sender === page) drags++ }
  try {
    await invoke('settings.update', { dragFromTopOfWebpages: true, peekOnShiftClick: true })
    const id = await invoke('tab.new', { url })
    page = await until(async () => webContents.fromId((await state()).tabs[id]?.webContentsId ?? -1), 'tab')
    page.setBackgroundThrottling(false)
    const run = js => page.executeJavaScript(js)
    await until(() => page.getURL() === url && !page.isLoadingMainFrame(), 'navigation')
    await until(() => run('document.visibilityState === "visible" && !!document.querySelector("#activate")'), 'visible test page')
    page.debugger.attach('1.3')
    await require('./capture-view.cjs')(page)
    const pointer = data => page.debugger.sendCommand('Input.dispatchMouseEvent', data)
    const click = async (selector, modifiers = 0) => {
      const { x, y } = await run(`(() => {
        const node = document.querySelector(` + JSON.stringify(selector) + `)
        const rect = (node.shadowRoot?.querySelector('a') || node).getBoundingClientRect()
        return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
      })()`)
      for (const type of ['mousePressed', 'mouseReleased']) await pointer({ type, x, y, button: 'left', clickCount: 1, modifiers })
    }
    const peek = async () => Object.values((await state()).windows).find(w => w.peekTabId)?.peekTabId
    const closePeek = async () => {
      if (await peek()) {
        await invoke('peek.close')
        await until(async () => !(await peek()), 'closing Peek')
        await wait(180)
      }
    }

    checks.isolation = await run('isSecureContext && !window.openarc && !window.process && !window.require')
    checks.synthetic = await run('document.querySelector("#activate").click(), window.activation.join() === "false,false,false"')
    await click('#activate')
    checks.activation = await run('window.activation.join() === "true,true,true"')
    await click('#entry button')
    checks.required = await run('!window.submission && document.querySelector("#entry input").matches(":invalid")')
    await page.debugger.sendCommand('Input.insertText', { text: 'π+3' })
    await click('#entry button')
    checks.submitter = await run('window.submission?.flat().join() === "query,π+3,mode,search"')

    for (const [name, trigger, selector, open] of [
      ['dialog', '#open', 'dialog', 'dialog:modal'], ['popover', '#toggle', '#card', '#card:popover-open']
    ]) {
      await click(trigger)
      await until(() => run('!!document.querySelector(' + JSON.stringify(open) + ')'), 'open ' + name)
      if (dir) req('node:fs').writeFileSync(dir + '/' + name + '.png', await require('./capture-view.cjs')(page))
      const scroll = () => run('document.querySelector(' + JSON.stringify(selector) + ').scrollTop')
      const point = await run(`(() => {
        const panel = document.querySelector(` + JSON.stringify(selector) + `)
        const { x, y } = panel.getBoundingClientRect()
        window.scrollProbe = { max: panel.scrollHeight - panel.clientHeight, wheel: [], scroll: [] }
        panel.addEventListener('wheel', e => scrollProbe.wheel.push(e.deltaY), { passive: true })
        panel.addEventListener('scroll', () => scrollProbe.scroll.push(panel.scrollTop))
        return { x: x + 100, y: y + 100 }
      })()`)
      const max = await run('scrollProbe.max')
      const wheel = async (deltaY, expected) => {
        const count = await run('scrollProbe.wheel.length')
        await pointer({ type: 'mouseWheel', ...point, deltaX: 0, deltaY })
        try {
          await until(() => run('scrollProbe.wheel.length > ' + count), name + ' wheel ' + deltaY)
          if (expected !== undefined) await until(async () => Math.abs(await scroll() - expected) < 1, name + ' scroll to ' + expected)
          await run('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
        } catch (error) {
          throw Error(error.message + ' ' + JSON.stringify(await run('scrollProbe')))
        }
      }
      await pointer({ type: 'mouseMoved', ...point })
      // Check the round trip before asking macOS for elastic feedback at the lower edge.
      await wheel(108, 108)
      await wheel(max - 108, max)
      await wheel(-max, 0)
      checks[name + 'ReturnToTop'] = await run('scrollY === 0')
      await wheel(max, max)
      await wheel(240, max)
      checks[name + 'Scroll'] = max > 500 && await run('scrollY === 0 && scrollProbe.wheel.length === 5')
      if (name === 'dialog') {
        await run('document.querySelector("dialog button").scrollIntoView({ block: "nearest" })')
        await click('dialog button')
        checks.dialogReturn = await run('document.querySelector("dialog").returnValue === "done" && document.activeElement.id === "open"')
      } else {
        await click('#activate')
        checks.lightDismiss = await run('!document.querySelector("#card:popover-open") && window.activation[0]')
      }
    }

    const records = await run('(' + exerciseAPIs.toString() + ')()')
    Object.assign(checks, records.checks)
    Object.assign(errors, records.errors)

    await run('document.querySelector("#regular").dispatchEvent(new MouseEvent("click",{bubbles:true,cancelable:true,shiftKey:true}))')
    await wait(250)
    checks.syntheticPeek = !(await peek())
    await closePeek()
    for (const selector of ['#regular', '#shadow']) {
      await click(selector, 8)
      await wait(360)
      const previewId = await peek()
      checks[selector.slice(1) + 'Peek'] = !!previewId && (await state()).tabs[previewId]?.url === url + 'preview'
      await closePeek()
    }
    await invoke('settings.update', { peekOnShiftClick: false, sharedQuotes: true })
    await wait(160)
    await click('#regular', 8)
    await wait(250)
    checks.peekDisabled = !(await peek())
    await closePeek()
    const quote = () => run('!!document.querySelector("html > div[style*=fixed]")')
    const select = async selector => {
      await run('window.addEventListener("mouseup", () => getSelection().selectAllChildren(document.querySelector(' + JSON.stringify(selector) + ')), { once: true })')
      await click(selector)
      await wait(180)
    }
    await select('#sample')
    checks.selectedText = await quote()
    await run('scrollBy(0, 70)')
    await wait(130)
    checks.dismissQuote = !(await quote())
    await run('scrollTo(0,0)')
    await wait(130)
    await select('[contenteditable]')
    checks.editingQuote = !(await quote())
    await invoke('settings.update', { sharedQuotes: false })
    ipcMain.on('window-drag-move', count)
    for (const [name, x] of [['plain', 20], ['shadowButton', 120], ['plaintext', 225], ['slider', 430], ['draggable', 328]]) {
      drags = 0
      for (const [type, pos, buttons] of [['mousePressed', x, 1], ['mouseMoved', x + 4, 1], ['mouseReleased', x + 4, 0]]) {
        await pointer({ type, x: pos, y: 8, button: 'left', buttons, clickCount: 1 })
      }
      await wait(100)
      checks[name + 'Drag'] = name === 'plain' ? drags > 0 : drags === 0
    }
    drags = 0
    await run(`(() => {
      const blank = document.querySelector('#blank')
      for (const type of ['mousedown', 'mousemove', 'mouseup']) blank.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, buttons: 1, screenX: type === 'mousemove' ? 3 : 2 }))
    })()`)
    await wait(120)
    checks.syntheticDrag = drags === 0
    return { checks, errors, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    ipcMain.off('window-drag-move', count)
    if (page && !page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    server.close()
    server.closeAllConnections()
  }
}

async function exerciseAPIs() {
  const checks = {}
  const errors = {}
  const test = async (name, task) => {
    let timer
    try {
      const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(Error('No response')), 4000) })
      checks[name] = !!await Promise.race([task(), timeout])
    } catch (e) {
      checks[name] = false
      errors[name] = String(e)
    } finally {
      clearTimeout(timer)
    }
  }
  await test('module', async () => (await import('/module.js')).default === 43)
  await test('clipboardData', async () => {
    const transfer = new DataTransfer()
    transfer.setData('text/plain', 'sample')
    const copy = new ClipboardEvent('copy', { clipboardData: transfer })
    const item = new ClipboardItem({ 'text/plain': new Blob(['hello'], { type: 'text/plain' }) })
    return copy.clipboardData.getData('text/plain') === 'sample' && await (await item.getType('text/plain')).text() === 'hello'
  })
  await test('canvas', async () => {
    const canvas = document.createElement('canvas')
    const context = canvas.getContext('2d', { willReadFrequently: true })
    context.fillStyle = '#1b72d9'
    context.fillRect(0, 0, 4, 4)
    const image = await createImageBitmap(await new Promise(resolve => canvas.toBlob(resolve)))
    context.clearRect(0, 0, 4, 4)
    context.drawImage(image, 0, 0)
    image.close()
    return context.getImageData(1, 1, 1, 1).data.join() === '27,114,217,255'
  })
  await test('fileReader', async () => {
    const file = new File(['hello'], 'test.txt', { type: 'text/plain' })
    const reader = new FileReader()
    const text = new Promise(resolve => { reader.onload = () => resolve(reader.result) })
    reader.readAsText(file)
    return await text === 'hello' && await file.slice(1).text() === 'ello'
  })
  await test('indexedDB', async () => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('test', 1)
      open.onupgradeneeded = () => open.result.createObjectStore('items')
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      const rows = db.transaction('items', 'readwrite').objectStore('items')
      rows.put({ value: 1n }, 'key')
      const result = rows.get('key')
      await new Promise((resolve, reject) => {
        rows.transaction.oncomplete = resolve
        rows.transaction.onabort = () => reject(rows.transaction.error)
      })
      return result.result.value === 1n
    } finally {
      db.close()
    }
  })
  await test('privateFileSystem', async () => {
    const root = await navigator.storage.getDirectory()
    const file = await root.getFileHandle('test.txt', { create: true })
    try {
      const stream = await file.createWritable()
      await stream.write('round trip')
      await stream.close()
      return await (await file.getFile()).text() === 'round trip'
    } finally {
      await root.removeEntry('test.txt')
    }
  })
  await test('cache', async () => {
    const cache = await caches.open('test')
    await cache.add('/asset')
    return await (await cache.match('/asset')).text() === 'downloaded'
  })
  await test('serverEvents', async () => {
    const source = new EventSource('/events')
    try {
      return await new Promise((resolve, reject) => {
        source.onmessage = event => resolve(event.data === 'ready' && event.lastEventId === '1')
        source.onerror = () => reject(Error('EventSource failed'))
      })
    } finally {
      source.close()
    }
  })
  await test('sharedWorker', async () => {
    const worker = new SharedWorker('/shared.js')
    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = () => reject(Error('Worker failed'))
        worker.port.onmessage = e => resolve(e.data === 'HELLO')
        worker.port.postMessage('hello')
      })
    } finally {
      worker.port.close()
    }
  })
  await test('serviceWorker', async () => {
    const reg = await navigator.serviceWorker.register('/sw.js')
    try {
      await navigator.serviceWorker.ready
      if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
      return await (await fetch('/offline')).text() === 'intercepted'
    } finally {
      await reg.unregister()
    }
  })
  return { checks, errors }
}
