// Browser drag and uploads use CDP and scratch files. The native outgoing drag is intercepted before any action.
module.exports = async (req, dir) => {
  const { app, webContents, nativeImage } = req('electron')
  if (app.isPackaged || !process.env.OA_TEST_WINDOW || !app.commandLine.hasSwitch('user-data-dir')) throw Error('Requires isolated development instance')
  const fs = req('node:fs')
  const path = req('node:path')
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (...args) => shell.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const state = () => invoke('state.get')
  const initial = await state()
  if (initial.downloads.length || Object.keys(initial.tabs).length || initial.profiles.length !== 1) throw Error('Requires an empty isolated profile')
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
  const bounded = async pending => {
    let timer
    try {
      return await Promise.race([pending, new Promise(resolve => { timer = setTimeout(() => resolve({ timeout: true }), 3000) })])
    } finally {
      clearTimeout(timer)
    }
  }
  const until = async (test, name) => {
    for (let n = 0; n < 120; n++) {
      const result = await test()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + name)
  }
  const received = []
  const server = req('node:http').createServer((request, response) => {
    if (request.url === '/fixture') {
      return response.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="drag.txt"' }).end('local text')
    }
    if (request.method === 'POST' && request.url === '/upload') {
      let body = ''
      request.setEncoding('utf8').on('data', chunk => { body += chunk })
      request.on('end', () => {
        received.push(body)
        response.writeHead(204).end()
      })
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html><meta charset=utf-8><title>Transfer test</title>
    <style>body{height:100vh}</style>
    <form><input type=file multiple name=docs></form><p>Drop files here</p>
    <script>
      const input = document.querySelector('input')
      const inspectHandle = async handle => ({
        access: await handle.queryPermission(),
        write: await handle.queryPermission({ mode: 'readwrite' }),
        handle: await handle.getFile().then(f => f.text(), error => error.name)
      })
      window.events = []
      for (const name of ['input', 'change']) input.addEventListener(name, e => events.push([name, e.isTrusted]))
      for (const name of ['dragenter', 'dragover']) document.addEventListener(name, e => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
      })
      document.addEventListener('drop', async e => {
        e.preventDefault()
        try {
          const [item] = e.dataTransfer.items
          const file = item.getAsFile()
          const entry = item.webkitGetAsEntry()
          const pending = item.getAsFileSystemHandle()
          const sample = { trusted: e.isTrusted, text: await file.text(), name: file.name, hidden: !file.path, entry: entry?.name }
          const handle = window.handle = await pending
          window.drop = { ...sample, ...await inspectHandle(handle) }
        } catch (error) {
          window.drop = { error: error.name }
        }
      })
    </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const dragged = []
  const savedIcon = app.getFileIcon
  const savedDrag = shell.startDrag
  const checks = {}
  const results = {}
  try {
    const capture = data => dragged.push(data.file)
    shell.startDrag = capture
    if (shell.startDrag !== capture) throw Error('Unable to isolate the drag destination')
    const downloadPath = fs.mkdtempSync(path.join(dir, 'transfer-'))
    await invoke('settings.update', { downloadPath, askWhereToSave: false })
    if ((await state()).settings.downloadPath !== downloadPath) throw Error('Downloads are not isolated')
    const url = 'http://127.0.0.1:' + server.address().port + '/'
    const tabId = await invoke('tab.new', { url })
    const page = webContents.fromId((await state()).tabs[tabId].webContentsId)
    await until(() => page.getTitle() === 'Transfer test', 'website')
    const download = async () => {
      const known = new Set((await state()).downloads.map(item => item.id))
      page.downloadURL(url + 'fixture')
      const file = await until(async () => (await state()).downloads.find(item => !known.has(item.id) && item.state === 'completed'), 'download')
      if (path.dirname(file.savePath) !== downloadPath || fs.readFileSync(file.savePath, 'utf8') !== 'local text') throw Error('Unexpected download')
      return file
    }
    const file = await download()
    const icon = nativeImage.createFromBitmap(Buffer.alloc(16, 255), { width: 2, height: 2 })
    const extra = path.join(downloadPath, 'Résumé 2.txt')
    fs.writeFileSync(extra, 'second file')
    const read = js => page.executeJavaScript(js)
    page.debugger.attach('1.3')
    try {
      const send = (method, data) => page.debugger.sendCommand(method, data)
      const { root } = await send('DOM.getDocument')
      const { nodeId } = await send('DOM.querySelector', { nodeId: root.nodeId, selector: 'input' })
      await send('DOM.setFileInputFiles', { nodeId, files: [file.savePath, extra] })
      const list = await read('Promise.all([...input.files].map(async f => [f.name, await f.text(), !f.path]))')
      checks.multiple = JSON.stringify(list) === JSON.stringify([['drag.txt', 'local text', true], [path.basename(extra), 'second file', true]])
      checks.inputEvents = JSON.stringify(await read('events')) === JSON.stringify([['input', true], ['change', true]])
      checks.privatePath = !(await read('input.value')).includes(downloadPath)
      const status = await read('fetch("/upload", {method: "POST", body: new FormData(document.forms[0])}).then(r => r.status)')
      checks.formPost = status === 204 && received.length === 1 && ['drag.txt', 'local text', 'second file'].every(value => received[0].includes(value)) && !received[0].includes(downloadPath)
      checks.reset = await read('document.forms[0].reset(); input.value === "" && !input.files.length')
      const drop = async () => {
        await read('window.drop = null')
        for (const type of ['dragEnter', 'dragOver', 'drop']) {
          await send('Input.dispatchDragEvent', { type, x: 130, y: 160, data: { items: [], files: [file.savePath], dragOperationsMask: 1 } })
        }
        return until(() => read('window.drop'), 'drag event')
      }
      const sample = results.drop = await drop()
      checks.droppedFile = sample.trusted && sample.text === 'local text' && sample.name === 'drag.txt' && sample.hidden && sample.entry === sample.name
      checks.noWriteGrant = ['denied', 'prompt'].includes(sample.write)
      checks.droppedFileHandleRead = sample.access === 'granted' && sample.handle === 'local text'
      const origin = new URL(url).origin
      const fileSetting = async () => (await invoke('site.permissions', { tabId })).find(p => p.permission === 'fileSystem')?.setting
      const permissions = path.join(app.getPath('userData'), 'site-permissions.json')
      const noSavedRule = () => !fs.existsSync(permissions) || !JSON.parse(fs.readFileSync(permissions, 'utf8'))[origin]?.fileSystem
      checks.dropNoSavedRule = noSavedRule() && await fileSetting() === 'ask'

      // Observe the actual prompt without replacing Electron's permission handlers.
      const windowId = new URL(shell.getURL()).searchParams.get('windowId')
      const overlay = await until(() => webContents.getAllWebContents().find(w => {
        const query = URL.parse(w.getURL())?.searchParams
        return query?.get('view') === 'overlay' && query.get('windowId') === windowId && !w.isLoading()
      }), 'transfer test overlay')
      await overlay.executeJavaScript(`(() => {
        const prompts = window.transferPrompts = []
        const seen = new Set()
        window.stopTransferProbe = window.openarc.on('overlay', state => {
          const p = state?.permission
          if (state?.kind !== 'permission' || p?.permission !== 'fileSystem' || seen.has(p.requestId)) return
          seen.add(p.requestId)
          const scope = {
            tab: state.tabId === ${JSON.stringify(tabId)}, origin: p.origin === ${JSON.stringify(origin)},
            file: p.file?.name === 'drag.txt', regular: p.file?.directory === false && !p.file.restricted,
            readOnly: p.file?.readOnly === true
          }
          const allow = !prompts.length && Object.values(scope).every(Boolean)
          prompts.push({ ...scope, allow })
          void window.openarc.invoke('permission.respond', { requestId: p.requestId, allow, remember: false })
        })
      })()`)
      try {
        results.readRequest = await bounded(page.executeJavaScript(`(async () => {
          const active = navigator.userActivation.isActive
          const permission = await window.handle.requestPermission({ mode: 'read' }).catch(error => error.name)
          return { active, permission, ...await inspectHandle(window.handle) }
        })()`, true))
      } finally {
        results.filePrompts = await overlay.executeJavaScript(`(() => {
          window.stopTransferProbe()
          const prompts = window.transferPrompts
          delete window.stopTransferProbe
          delete window.transferPrompts
          return prompts
        })()`)
        if (results.readRequest?.timeout) await invoke('overlay.close')
      }
      const requested = results.readRequest
      checks.readRequestSettled = requested.active === true && !requested.timeout
      checks.scopedFilePrompt = results.filePrompts.every(p => p.allow)
      checks.readOnlyRequest = ['denied', 'prompt'].includes(requested.write)
      checks.grantReadable = requested.permission !== 'granted' || (requested.access === 'granted' && requested.handle === 'local text')
      checks.droppedFileHandleRequestRead = requested.permission === 'granted' && requested.handle === 'local text'
      checks.noSavedAllow = noSavedRule() && await fileSetting() === 'ask'
      await invoke('site.setPermission', { tabId, permission: 'fileSystem', setting: 'block' })
      checks.siteBlocked = await fileSetting() === 'block'
      const denied = sample => sample.access === 'denied' && sample.handle === 'NotAllowedError' && sample.write === 'denied'
      const original = results.originalAfterBlock = await bounded(read('inspectHandle(window.handle)'))
      checks.blockedOriginalHandle = denied(original)
      const blocked = await drop()
      checks.blockedHandles = denied(blocked)
      checks.blockPreservesOrdinaryFile = blocked.text === 'local text'
      await invoke('site.setPermission', { tabId, permission: 'fileSystem', setting: 'ask' })
      checks.resetFileRule = noSavedRule() && await fileSetting() === 'ask'
      checks.noResurrection = denied(await read('inspectHandle(window.handle)'))
      const repeated = await drop()
      checks.redrop = repeated.access === 'granted' && repeated.handle === 'local text' && repeated.write === 'denied'
      // Store the real Chromium handle without serializing the path into the page.
      await read(`new Promise((resolve, reject) => {
        const open = indexedDB.open('handle', 1)
        open.onupgradeneeded = () => open.result.createObjectStore('files')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const tx = db.transaction('files', 'readwrite')
          tx.objectStore('files').put(window.handle, 'dropped')
          tx.oncomplete = () => { db.close(); resolve(true) }
          tx.onabort = () => reject(tx.error)
        }
      })`)
      await page.loadURL(url + '?next-document')
      const restored = await read(`new Promise((resolve, reject) => {
        const open = indexedDB.open('handle', 1)
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const get = db.transaction('files').objectStore('files').get('dropped')
          get.onerror = () => reject(get.error)
          get.onsuccess = () => { db.close(); window.savedHandle = get.result; resolve(inspectHandle(window.savedHandle)) }
        }
      })`)
      checks.noReloadGrant = denied(restored)
      await read(`(() => {
        const dataTransfer = new DataTransfer()
        dataTransfer.items.add(new File(['simulated'], 'drag.txt'))
        document.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
      })()`)
      checks.noSyntheticGrant = denied(await read('inspectHandle(window.savedHandle)'))
    } finally {
      if (!page.isDestroyed() && page.debugger.isAttached()) page.debugger.detach()
    }

    const drag = async (name, expected, during) => {
      const start = dragged.length
      app.getFileIcon = async fileName => {
        if (fileName !== file.savePath) return savedIcon.call(app, fileName)
        if (during) await during()
        return icon
      }
      const error = await invoke('download.drag', { id: file.id }).then(() => null, e => e.name)
      const count = dragged.length - start
      checks[name] = !error && count === expected && dragged.slice(start).every(p => p === file.savePath)
      results[name] = { count, error }
    }
    await drag('stableDownload', 1)
    await drag('iconUnavailable', 0, () => { throw Error('Missing icon') })
    const moved = file.savePath + '.later'
    await drag('replacedFile', 0, () => {
      fs.renameSync(file.savePath, moved)
      fs.writeFileSync(file.savePath, 'other text')
    })
    fs.renameSync(moved, file.savePath)
    await drag('replacedWithLink', 0, () => {
      fs.renameSync(file.savePath, moved)
      fs.symlinkSync(moved, file.savePath)
    })
    fs.unlinkSync(file.savePath)
    fs.renameSync(moved, file.savePath)
    await drag('modifiedFile', 0, () => fs.writeFileSync(file.savePath, 'changed while fetching icon'))
    await drag('clearedRecord', 0, () => invoke('download.clear'))
    checks.cleared = !(await state()).downloads.some(d => d.id === file.id)
    return { checks, results, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    app.getFileIcon = savedIcon
    shell.startDrag = savedDrag
    server.close()
  }
}
