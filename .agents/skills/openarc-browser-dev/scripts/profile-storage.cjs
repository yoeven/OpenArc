// Real HTTP caches, offline storage and locally generated extension packages in two disposable profiles.
module.exports = async (req, dir) => {
  const { app, session, webContents } = req('electron')
  if (app.isPackaged || !app.commandLine.hasSwitch('oa-isolated-test') || app.commandLine.getSwitchValue('proxy-server') !== 'http://127.0.0.1:1') throw Error('Requires loopback isolation')
  const fs = req('node:fs')
  const { join } = req('node:path')
  const { id, spki, author } = require('./store-package.cjs')
  const checks = {}
  const wait = ms => new Promise(ok => setTimeout(ok, ms))
  const until = async (label, read) => {
    for (let i = 0; i < 150; i++) {
      const result = await read()
      if (result) return result
      await wait(50)
    }
    throw Error('Timed out waiting for ' + label)
  }
  const shell = webContents.getAllWebContents().find(w => w.getURL().includes('view=shell'))
  const invoke = (wc, ...args) => wc.executeJavaScript('window.openarc.invoke(...' + JSON.stringify(args) + ')')
  const act = (...args) => invoke(shell, ...args)
  const open = async url => {
    const tab = await act('tab.new', { url })
    return until(url, async () => {
      const wc = webContents.fromId((await act('state.get')).tabs[tab]?.webContentsId ?? -1)
      return wc?.getURL() === url && !wc.isLoading() && wc
    })
  }
  const body = Buffer.alloc(2 ** 20, 3)
  const server = req('node:http').createServer((request, response) => {
    if (request.url.startsWith('/asset')) {
      response.writeHead(200, { 'Cache-Control': 'public, max-age=86400' })
      response.end(body)
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' })
      response.end('<title>Storage</title>')
    }
  })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const origin = 'http://127.0.0.1:' + server.address().port
  try {
    const page = await open(origin + '/')
    const first = page.session
    const secondId = await act('profile.new', { name: 'Other' })
    const other = session.fromPartition('persist:profile-' + secondId)
    for (const ses of [first, other]) await (await ses.fetch(origin + '/asset')).arrayBuffer()
    const otherCache = await other.getCacheSize()
    await page.executeJavaScript(`(async () => {
      localStorage.setItem('keep', 'yes')
      document.cookie = 'login=keep'
      await (await caches.open('offline')).put('/saved', new Response(new Uint8Array(1048576)))
      await new Promise((resolve, reject) => {
        const request = indexedDB.open('local', 1)
        request.onupgradeneeded = () => request.result.createObjectStore('items').put('draft', 1)
        request.onsuccess = () => { request.result.close(); resolve() }
        request.onerror = reject
      })
    })()`)
    // A mismatched file of the same length must keep its own bytes and inode.
    const install = async (ses, key, value, version = '1.0') => {
      const path = join(app.getPath('userData'), 'Profiles', key, 'Extensions', id, version + '_0')
      fs.mkdirSync(join(path, 'data'), { recursive: true })
      fs.writeFileSync(join(path, 'manifest.json'), JSON.stringify({ manifest_version: 3, version, name: 'Storage fixture', key: spki(author).toString('base64') }))
      const file = join(path, 'data', 'large.bin')
      const unique = join(path, 'data', 'unique.bin')
      fs.writeFileSync(file, body)
      fs.writeFileSync(unique, Buffer.alloc(65536, value))
      const before = fs.statSync(unique).ino
      const ino = fs.statSync(file).ino
      if ((await ses.extensions.loadExtension(path)).id !== id) throw Error('Wrong extension')
      return { file, unique, before, ino, path }
    }
    const a = await install(first, 'default', 1)
    const b = await install(other, secondId, 2)
    await until('APFS replacement', () => fs.statSync(b.file).ino !== b.ino)
    // du counts clones twice. Compare APFS clone IDs separately from file IDs.
    const cloneIds = req('node:child_process').execFileSync('/usr/bin/python3', ['-c', `import ctypes as c, struct, sys
lib = c.CDLL(None)
for file in sys.argv[1:]:
    data = c.create_string_buffer(12)
    attrs = struct.pack('HHIIIII', 5, 0, 0, 0, 0, 0, 0x100)
    assert lib.getattrlist(file.encode(), attrs, data, 12, 32) == 0
    print(struct.unpack('<IQ', data.raw)[1])`, a.file, b.file], { encoding: 'utf8' }).trim().split('\n')
    checks.clone = cloneIds.length === 2 && cloneIds[0] !== '0' && cloneIds[0] === cloneIds[1] && fs.statSync(a.file).ino !== fs.statSync(b.file).ino
    checks.different = b.before === fs.statSync(b.unique).ino && fs.readFileSync(b.unique)[0] === 2
    fs.writeFileSync(b.file, Buffer.alloc(body.length, 4))
    checks.independent = fs.readFileSync(a.file).equals(body)
    other.extensions.removeExtension(id)
    fs.rmSync(b.path, { recursive: true })
    const update = await install(other, secondId, 3, '2.0')
    checks.update = other.extensions.getExtension(id)?.version === '2.0' && first.extensions.getExtension(id)?.version === '1.0'
    other.extensions.removeExtension(id)
    fs.rmSync(update.path, { recursive: true })
    checks.removal = first.extensions.getExtension(id)?.version === '1.0' && fs.readFileSync(a.file).equals(body)
    const settings = await open('openarc://browser-settings/privacy')
    const run = code => settings.executeJavaScript(code)
    const click = label => until(label, () => run(`(() => {
      const button = [...document.querySelectorAll('button')].reverse().find(b => !b.disabled && b.innerText.includes(${JSON.stringify(label)}))
      if (button) button.click()
      return !!button
    })()`))
    const usage = await invoke(settings, 'browser.storageUsage')
    checks.measurements = usage.cache >= body.length && usage.sites >= body.length && usage.extensions >= body.length && typeof usage.code === 'number'
    await click('Profile storage')
    await until('sizes', () => run("location.pathname === '/privacy/storage' && document.body.innerText.includes('Code cache') && !document.body.innerText.includes('Calculating')"))
    await wait(200)
    fs.writeFileSync(join(dir, 'storage.png'), await require('./capture-view.cjs')(settings))
    await click('Clear cache')
    await click('Cancel')
    checks.cancel = await first.getCacheSize() >= body.length
    await (await first.fetch(origin + '/asset2')).arrayBuffer()
    await run(`document.querySelector('button[title="Refresh disk usage"]').click()`)
    checks.refresh = await until('refresh', () => run("document.body.innerText.includes('2 MB')"))
    await click('Clear cache')
    await until('confirmation', () => run("document.body.innerText.includes('Clear cached images and files?')"))
    await click('Clear cache')
    await until('empty cache', async () => (await first.getCacheSize()) < body.length)
    await until('updated row', () => run("!document.body.innerText.includes('Clear cached images and files?') && [...document.querySelectorAll('button')].some(b => b.innerText === 'Clear cache' && b.disabled) && !document.body.innerText.includes('Calculating')"))
    checks.cleared = (await invoke(settings, 'browser.storageUsage')).cache === 0
    checks.otherProfile = otherCache >= body.length && await other.getCacheSize() === otherCache
    checks.keptData = await page.executeJavaScript(`(async () => {
      const draft = await new Promise(resolve => {
        const request = indexedDB.open('local')
        request.onsuccess = () => {
          const read = request.result.transaction('items').objectStore('items').get(1)
          read.onsuccess = () => resolve(read.result)
        }
      })
      return draft === 'draft' && document.cookie.includes('login=keep') && localStorage.getItem('keep') === 'yes' &&
        (await (await caches.match('/saved')).arrayBuffer()).byteLength === 1048576
    })()`)
    return { checks, failed: Object.keys(checks).filter(key => !checks[key]) }
  } finally {
    server.close()
  }
}
