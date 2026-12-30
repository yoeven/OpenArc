// Called by packaged-sites.mjs --local-files or --public-documents in a disposable signed profile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { setTimeout as wait } from 'node:timers/promises'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inspectPage, until } from './site-probe.mjs'
import { assertTestProfile } from './test-profile.mjs'

const address = path => pathToFileURL(path).href

// The signed Electron debugger lacks Page.printToPDF. Make two small vector pages in memory.
function samplePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 5 0 R] /MediaBox [0 0 200 300] /Resources << >> >>'
  ]
  for (const color of ['0 0 1', '1 0 0']) {
    const stream = color + ' rg 25 30 150 240 re f\n'
    objects.push('<< /Type /Page /Parent 2 0 R /Contents ' + (objects.length + 2) + ' 0 R >>')
    objects.push('<< /Length ' + stream.length + ' >>\nstream\n' + stream + 'endstream')
  }
  let pdf = '%PDF-1.4\n'
  const offsets = ['0000000000 65535 f ']
  for (const object of objects) {
    const id = offsets.length
    offsets.push(String(pdf.length).padStart(10, '0') + ' 00000 n ')
    pdf += id + ' 0 obj\n' + object + '\nendobj\n'
  }
  return pdf + 'xref\n0 ' + offsets.length + '\n' + offsets.join('\n') + '\ntrailer\n<< /Root 1 0 R /Size ' + offsets.length + ' >>\nstartxref\n' + pdf.length + '\n%%EOF\n'
}

function checkRegistration(app) {
  const plist = join(app, 'Contents/Info.plist')
  const entries = JSON.parse(execFileSync('/usr/bin/plutil', ['-extract', 'CFBundleDocumentTypes', 'json', '-o', '-', plist]))
  const ordinary = ['html', 'htm', 'xhtml', 'shtml', 'svg', 'pdf']
  const alternate = 'mhtml mht png jpg jpeg gif webp avif bmp ico txt text md markdown json xml css js mjs webm mp4 m4v wav mp3 m4a flac ogg oga ogv opus'.split(' ')
  for (const ext of [...ordinary, ...alternate]) {
    const matches = entries.filter(entry => entry.CFBundleTypeExtensions?.includes(ext))
    assert.equal(matches.length, 1, 'Expected one association for ' + ext)
    assert.equal(matches[0].CFBundleTypeRole, 'Viewer')
    if (alternate.includes(ext)) assert.equal(matches[0].LSHandlerRank, 'Alternate', 'Alternate rank for ' + ext)
  }
  console.log('Signed registration verified for', ordinary.length + alternate.length, 'formats, including', alternate.length, 'alternate viewers')
}

async function checkDocument({ instance, invoke }, file, check) {
  const url = address(file)
  const state = () => invoke('state.get')
  const tab = await until('document registration', async () => Object.values((await state()).tabs).find(t => t.url === url))
  const format = extname(file).slice(1).toUpperCase()
  console.log('Selecting generated document', format)
  await invoke('tab.activate', { tabId: tab.id })
  await until('selected document', async () => {
    const current = await state()
    return Object.values(current.windows).some(w => w.kind === 'main' && w.focusedTabId === tab.id) && !current.tabs[tab.id]?.loading
  })
  console.log('Inspecting selected document', format)
  // Detach before activating the next tab. Only the shell needs a connection for the whole journey.
  const attached = []
  try {
    const page = await inspectPage(instance, attached, target => target === url)
    await until('document loaded', () => page.evaluate('document.readyState === "complete"'))
    assert.ok(await page.evaluate('typeof window.openarc === "undefined" && typeof process === "undefined" && typeof require === "undefined"'))
    await check(page)
    console.log('Verified document', format)
    return tab.id
  } finally {
    for (const socket of attached) socket.close()
  }
}

async function checkPdf(page, count) {
  await until('PDF content type', () => page.evaluate('navigator.pdfViewerEnabled && document.contentType === "application/pdf"'))
  const viewer = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/index.html'
  const frame = await until('Chromium PDF viewer', async () => {
    const { targetInfos } = await page.send('Target.getTargets')
    return targetInfos.find(target => target.type === 'iframe' && target.url === viewer)
  })
  const { sessionId } = await page.send('Target.attachToTarget', { targetId: frame.targetId, flatten: true })
  try {
    const expression = `(() => {
      const root = document.querySelector('pdf-viewer')?.shadowRoot
      const toolbar = root?.querySelector('viewer-toolbar')?.shadowRoot
      const pages = root?.querySelector('#sidenav')?.shadowRoot?.querySelector('#thumbnail-bar')?.shadowRoot?.querySelectorAll('viewer-thumbnail')
      if (!toolbar?.querySelector('#zoom-controls input') || pages?.length !== ${count}) return false
      const text = toolbar.querySelector('#text-annotate')
      if (!text?.getClientRects().length || text.disabled) return false
      const thumbnail = pages[0].shadowRoot?.querySelector('canvas')
      if (!thumbnail?.width || !thumbnail.height) return false
      const sample = document.createElement('canvas').getContext('2d')
      sample.drawImage(thumbnail, 0, 0, 48, 64)
      const pixels = new Uint32Array(sample.getImageData(0, 0, 48, 64).data.buffer)
      return pixels.some(value => value !== pixels[0])
    })()`
    await until('signed Add Text control and rendered PDF thumbnail', async () => {
      const result = await page.send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
      return result.result.value === true
    })
  } finally {
    await page.send('Target.detachFromTarget', { sessionId })
  }
}

// Keep the transfer open beyond the Dock update interval, even on a fast runner.
async function checkDownloadProgress(ctx, downloads) {
  let response
  const server = createServer((req, res) => {
    if (req.url !== '/download' || response) return res.writeHead(404).end()
    response = res
    res.writeHead(200, {
      'Content-Disposition': 'attachment; filename="progress.txt"',
      'Content-Type': 'application/octet-stream',
      'Content-Length': 131072
    })
    res.write(Buffer.alloc(65536, 65))
  })
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + server.address().port + '/download'
    const transfer = async () => (await ctx.invoke('state.get')).downloads.find(d => d.url === url)
    const tabId = await ctx.invoke('tab.new', { url: 'about:blank' })
    await ctx.invoke('tab.navigate', { tabId, input: url })
    await until('active download', async () => (await transfer())?.state === 'progressing')
    await wait(300)
    assert.equal((await transfer()).state, 'progressing')
    response.end(Buffer.alloc(65536, 66))
    await until('finished download', async () => (await transfer())?.state === 'completed')
    await wait(200)
    const saved = await transfer()
    assert.equal(saved.savePath, join(downloads, 'progress.txt'))
    assert.deepEqual(readFileSync(saved.savePath), Buffer.concat([Buffer.alloc(65536, 65), Buffer.alloc(65536, 66)]))
    console.log('Shell responded during and after the held download. Both chunks matched.')
  } finally {
    server.close()
    server.closeAllConnections()
  }
}

export async function fileJourney(root, app, launch) {
  assertTestProfile(root)
  assert.equal(process.env.OA_PROFILE, join(root, 'profile'))
  checkRegistration(app)
  const folder = join(root, 'Generated files #1')
  mkdirSync(folder)
  const write = (name, bytes) => {
    const path = join(folder, name)
    writeFileSync(path, bytes, { flag: 'wx' })
    return path
  }
  const script = write('Example.JS', 'window.localScriptRan = true')
  const text = write('résumé #1.TXT', '<b>This is text</b>')
  const json = write('Items #2.JSON', '{"value":"fixture"}')
  const image = write('One pixel.GiF', Buffer.from('47494638396101000100800000000000ffffff2c00000000010001000002024401003b', 'hex'))
  const html = write('Print me.HtMl', '<!doctype html><title>Local document</title><h1>First page</h1><h1 style="break-before:page">Second page</h1>')
  const csv = write('example.csv', 'a,b\n1,2\n')
  const documents = [script, text, json, image, html]
  const pdf = write('Two pages #3.PDF', samplePdf())
  await launch(1, async ctx => {
    const state = () => ctx.invoke('state.get')
    const initial = await until('cold launch documents', async () => {
      const current = await state()
      return Object.keys(current.tabs).length >= documents.length && current
    })
    assert.deepEqual(Object.values(initial.tabs).map(tab => tab.url).sort(), documents.map(address).sort())
    assert.equal(Object.keys(initial.windows).length, 1)
    await checkDocument(ctx, script, async js => {
      assert.ok(await js.evaluate('window.localScriptRan === undefined && document.querySelector("pre")?.textContent === "window.localScriptRan = true"'))
    })
    await checkDocument(ctx, text, async txt => {
      assert.ok(await txt.evaluate('document.contentType === "text/plain" && !document.querySelector("b") && document.querySelector("pre")?.textContent === "<b>This is text</b>"'))
    })
    await checkDocument(ctx, json, async data => {
      assert.ok(await data.evaluate('document.contentType === "application/json" && JSON.parse(document.querySelector("pre").textContent).value === "fixture"'))
    })
    await checkDocument(ctx, image, async gif => {
      assert.ok(await gif.evaluate('document.contentType === "image/gif" && document.images[0]?.naturalWidth === 1 && document.images[0]?.naturalHeight === 1'))
    })
    const printableId = await checkDocument(ctx, html, async printable => {
      assert.equal(await printable.evaluate('document.querySelectorAll("h1").length'), 2)
    })
    assert.equal((await state()).downloads.length, 0)
    console.log('Setting disposable download destination')
    const downloads = join(root, 'file-output')
    mkdirSync(downloads)
    await ctx.invoke('settings.update', { downloadPath: downloads, askWhereToSave: false })
    assert.equal((await state()).settings.downloadPath, downloads)
    console.log('Checking CSV download')
    await ctx.invoke('tab.navigate', { tabId: printableId, input: address(csv) })
    const saved = await until('CSV download', async () => (await state()).downloads.find(d => d.url === address(csv) && d.state === 'completed'))
    assert.equal(saved.savePath, join(downloads, 'example.csv'))
    assert.deepEqual(readFileSync(saved.savePath), readFileSync(csv))
    assert.equal((await state()).tabs[printableId].url, address(html))
    console.log('Cold paths opened once, source stayed inert, JSON and image rendered, CSV downloaded without replacing the document')
    await checkDownloadProgress(ctx, downloads)
  }, [...documents, text, address(html), csv])

  await launch(2, async ctx => {
    await checkDocument(ctx, pdf, page => checkPdf(page, 2))
    const current = await ctx.invoke('state.get')
    assert.equal(Object.values(current.tabs).filter(tab => tab.url === address(pdf)).length, 1)
    assert.ok(!current.downloads.some(d => d.url === address(pdf)))
    console.log('Cold relaunch showed the Chromium PDF toolbar, two pages and the first rendered thumbnail without downloading the PDF')
  }, [pdf, pdf, address(pdf)])
}

// Only open the public directory and paper. Check the dataset link's layout without requesting it.
export async function publicDocuments({ instance, sockets, invoke, id, site, url, origin }) {
  const mirror = 'https://ftp.uni-erlangen.de/pub/facedb/'
  const paper = 'https://www.bioid.com/wp-content/uploads/AVBPA01BioID.pdf'
  const state = () => invoke('state.get')
  const page = target => inspectPage(instance, sockets, value => value === target)
  const click = async (doc, selector, href) => {
    const query = 'document.querySelector(' + JSON.stringify(selector) + ')'
    await doc.evaluate(query + '.scrollIntoView({ block: "center", behavior: "instant" })')
    const point = await until('visible control ' + selector, () => doc.evaluate(`(() => {
      const item = ${query}
      const box = item.getBoundingClientRect()
      const x = box.left + box.width / 2, y = box.top + box.height / 2
      if (item.contains(document.elementFromPoint(x, y))) return { x, y, href: item.href }
    })()`))
    if (href) assert.equal(point.href, href)
    for (const type of ['mousePressed', 'mouseReleased']) await doc.send('Input.dispatchMouseEvent', { type, x: point.x, y: point.y, button: 'left', clickCount: 1 })
  }
  await until('database landing page', () => site.evaluate('document.readyState === "complete" && !!document.querySelector(\'a[href$="BioID-FaceDatabase-V1.2.zip"]\')'), 25000)
  const sizes = [[1440, 900], [1280, 720], [1024, 768], [800, 600], [390, 844], [320, 568]]
  try {
    for (const [width, height] of sizes) {
      await site.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      await site.evaluate(`document.querySelector('a[href$="BioID-FaceDatabase-V1.2.zip"]').scrollIntoView({ block: 'center', behavior: 'instant' })`)
      await until('visible download link and loaded images at ' + width, () => site.evaluate(`(() => {
        const link = document.querySelector('a[href$="BioID-FaceDatabase-V1.2.zip"]')
        const r = link.getBoundingClientRect()
        const images = [...document.images].filter(i => i.offsetWidth && i.getBoundingClientRect().bottom > 0 && i.getBoundingClientRect().top < innerHeight)
        return innerWidth === ${width} && innerHeight === ${height} && document.documentElement.scrollWidth <= innerWidth &&
          r.left >= -1 && r.right <= innerWidth + 1 && r.width > 0 && r.height > 0 &&
          link.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)) &&
          [...document.images].some(i => i.offsetWidth && i.naturalWidth > 0) && images.every(i => i.complete && i.naturalWidth > 0)
      })()`))
    }
    await site.evaluate('window.scrollTo({ top: 0, behavior: "instant" })')
    const menu = '.mobile_menu_bar'
    await until('compact menu', () => site.evaluate('!!document.querySelector(".mobile_menu_bar")?.offsetWidth'))
    await click(site, menu)
    const isOpen = () => site.evaluate('[...document.querySelectorAll(".et_mobile_menu")].some(e => e.offsetHeight)')
    await until('expanded menu', isOpen)
    await click(site, menu)
    await until('collapsed menu', async () => !await isOpen())
    console.log('Database page fits', sizes.map(([w]) => w).join(', '), 'CSS pixels and the compact menu opens and closes')
  } finally {
    await site.send('Emulation.clearDeviceMetricsOverride')
  }

  await click(site, 'a[href="' + mirror + '"]', mirror)
  const directory = await page(mirror)
  await until('public mirror directory', () => directory.evaluate('[...document.links].filter(a => a.href.toLowerCase().endsWith(".zip")).length >= 3'), 22000)
  const tab = await until('selected mirror tab with a Back destination', async () => {
    const current = await state()
    const linked = Object.values(current.tabs).find(t => t.url === mirror && t.canGoBack)
    if (linked && Object.values(current.windows).some(w => w.focusedTabId === linked.id)) return linked
  })
  assert.notEqual(tab.id, id)
  await invoke('tab.back', { tabId: tab.id })
  await until('mirror closed and opener selected', async () => {
    const current = await state()
    return !current.tabs[tab.id] && Object.values(current.windows).some(w => w.focusedTabId === id)
  })
  assert.equal(await site.evaluate('performance.timeOrigin'), origin)
  await click(site, 'a[href$="/AVBPA01BioID.pdf"]', paper)
  await checkPdf(await page(paper), 6)
  assert.equal((await state()).tabs[id]?.url, paper)
  await invoke('tab.back', { tabId: id })
  const source = await page(url)
  await until('database restored', () => source.evaluate('document.body?.innerText.includes("Eye Position File Format")'))
  await invoke('tab.forward', { tabId: id })
  await checkPdf(await page(paper), 6)
  const current = await state()
  assert.equal(current.tabs[id]?.url, paper)
  assert.equal(current.downloads.length, 0)
  console.log('Back preserved the original document. The six-page PDF rendered before and after Back and Forward with no downloads.')
}
