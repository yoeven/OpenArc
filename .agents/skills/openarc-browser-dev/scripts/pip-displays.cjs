// Run with Node. Display, window, page and interval adapters are synthetic.
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const app = new EventEmitter()
const screen = new EventEmitter()
const primary = { id: 1, workArea: { x: 0, y: 24, width: 1280, height: 720 }, scaleFactor: 2 }
const left = { id: 2, workArea: { x: -1920, y: -300, width: 1920, height: 1080 }, scaleFactor: 1 }
const portrait = { id: 3, workArea: { x: 1280, y: 50, width: 600, height: 1200 }, scaleFactor: 1.5 }
const displays = [primary, left, portrait]
let pointer = { x: 85, y: 75 }
screen.getCursorScreenPoint = () => pointer
screen.getAllDisplays = () => displays
screen.getPrimaryDisplay = () => primary
screen.getDisplayMatching = rect => displays.find(({ workArea: a }) =>
  rect.x >= a.x && rect.x < a.x + a.width && rect.y >= a.y && rect.y < a.y + a.height) ?? primary
screen.getDisplayNearestPoint = screen.getDisplayMatching

const intervals = new Set()
const startInterval = callback => {
  intervals.add(callback)
  return callback
}
let skew = 0
const clock = { now: () => Date.now() + skew }
const startTimeout = (callback, ms, ...args) => Object.assign(setTimeout(callback, ms, ...args), { ms, callback })
const move = (timer, dx, dy) => {
  assert(intervals.has(timer))
  pointer = { x: pointer.x + dx, y: pointer.y + dy }
  timer()
}

class Panel extends EventEmitter {
  constructor({ x, y, width, height, minWidth, minHeight, maxWidth, maxHeight }) {
    super()
    this.contentView = { addChildView() {} }
    this.bounds = { x, y, width, height }
    this.least = { width: minWidth, height: minHeight }
    this.most = { width: maxWidth, height: maxHeight }
  }
  setAlwaysOnTop() {}
  setVisibleOnAllWorkspaces() {}
  showInactive() { this.visible = true }
  isVisible() { return this.visible }
  isDestroyed() { return this.destroyed }
  close() {
    this.destroyed = true
    this.emit('closed')
  }
  getBounds() { return { ...this.bounds } }
  getContentSize() { return [this.bounds.width, this.bounds.height] }
  setBounds(bounds) {
    const { x, y } = this.bounds
    this.bounds = { ...bounds }
    this.emit('resize')
    if (bounds.x !== x || bounds.y !== y) this.emit('moved')
  }
  setMinimumSize(width, height) {
    assert(width <= this.most.width && height <= this.most.height)
    this.least = { width, height }
  }
  setMaximumSize(width, height) {
    assert(width >= this.least.width && height >= this.least.height)
    this.most = { width, height }
  }
}

const origin = 'https://fixture.test'
const popup = 'blob:' + origin + '/fixture'
const contents = () => Object.assign(new EventEmitter(), {
  mainFrame: { origin, url: popup, isDestroyed: () => false, ipc: new EventEmitter(), send() {} },
  setBackgroundThrottling() {}, getBackgroundThrottling() { return true },
  setWindowOpenHandler(open) { this.open = open }, loadURL() {}, close() {}, send() {}, isDestroyed: () => false
})
class View {
  constructor({ webContents = contents() } = {}) { this.webContents = webContents }
  setBounds(bounds) { this.bounds = bounds }
  setBackgroundColor() {}
}
const source = new View()
let video
const native = {
  setFrame(_id, x, y, width, height) { video = { x, y, width, height } },
  tune() {}
}
const settings = {}
const storeListeners = new Set()
const store = {
  state: { settings }, update: fn => fn({ settings }),
  onChange(fn) {
    storeListeners.add(fn)
    return () => storeListeners.delete(fn)
  }
}
const browser = (display, id = 1) => ({
  id,
  win: Object.assign(new Panel(display.workArea), { isMinimized: () => false, show() {}, focus() {} }),
  kind: 'main',
  state: { activeSpaceId: 'elsewhere' },
  pageId: row => row,
  reveal() { this.revealed = true },
  newTab(options) { this.created = options },
  activateTab(id) { this.selected = id }
})
const focused = browser(primary, 2)
const owner = browser(left)
owner.pageId = row => row === 'row' ? 'detached' : row
app.focus = () => {}
const mocks = {
  electron: { app, screen, BaseWindow: Panel, WebContentsView: View, systemPreferences: { subscribeWorkspaceNotification() {}, unsubscribeWorkspaceNotification() {}, getAnimationSettings: () => ({ prefersReducedMotion: false }) } },
  './nativeWindows': { nativeWindows: () => native, nativeWindowId: () => 23 },
  './paths': { preloadPath() {}, uiUrl() {} },
  './uiSecurity': { lockUiView() {} },
  './tabs': { tabs: {
    view: () => source, rowId: id => id === 'detached' ? 'row' : id,
    get: id => ({ url: origin, spaceId: id === 'row' ? 'call' : null, windowScope: id === 'detached' ? owner.id : null }), finishFirstPaint() {}
  }, popupActivation: () => () => true },
  './store': { store },
  './windows': { windows: { pageOwner: id => id === 'detached' ? owner : null, forTab: () => focused } }
}
const code = ts.transpileModule(readFileSync('src/main/pip.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const api = {}
Function('exports', 'require', 'setInterval', 'clearInterval', 'setTimeout', 'Date', code)(api, id => mocks[id] ?? {}, startInterval, timer => intervals.delete(timer), startTimeout, clock)
const { pip } = api
const fits = ({ x, y, width, height }, { workArea: area }) => {
  assert([x, y, width, height].every(n => Number.isSafeInteger(n) && !Object.is(n, -0)))
  assert(width >= 224 && height >= 126)
  assert(x >= area.x + 10 && y >= area.y + 10)
  assert(x + width <= area.x + area.width - 10 && y + height <= area.y + area.height - 10)
}

function checkSourceWindow() {
  // Two windows can show distinct documents of the same Today row.
  pip.showTab('detached')
  assert.equal(owner.selected, 'detached')
  assert.equal(focused.selected, undefined)
  fits(pip.restingRect(16 / 9, 'detached'), left)
  pip.showTab('source')
  assert.equal(focused.selected, 'source')
  fits(pip.restingRect(16 / 9, 'source'), primary)
}

function checkClosedOwner() {
  const saved = mocks['./windows'].windows
  const peer = browser(primary, 3)
  peer.pageId = id => id === 'row' ? 'other-document' : id
  const replacement = browser(left, 4)
  const available = [peer, { ...browser(primary, 6), kind: 'incognito' }]
  const created = []
  const windows = mocks['./windows'].windows = {
    pageOwner: () => null,
    forTab: () => peer,
    all: () => available,
    createMain(options) {
      created.push(options)
      return replacement
    }
  }
  // A surviving peer's own document (and its fullscreen or DevTools state) must not be replaced.
  pip.showTab('row')
  assert.equal(peer.selected, undefined)
  assert.equal(replacement.selected, 'row')
  assert.equal(replacement.revealed, true)
  assert.deepEqual(created, [{ blank: true, spaceId: 'call' }])
  const compatible = browser(portrait, 5)
  available.push(compatible)
  pip.showTab('row')
  assert.equal(compatible.selected, 'row')
  available.pop()
  pip.showTab('detached')
  windows.quitting = true
  pip.showTab('row')
  windows.quitting = false
  app.emit('before-quit', { defaultPrevented: false })
  pip.showTab('row')
  app.emit('before-quit', { defaultPrevented: true })
  assert.equal(created.length, 1, 'Do not open a new window for an existing destination, a retired local page or shutdown')
  assert.equal(peer.selected, undefined)
  assert.equal(peer.revealed, undefined)
  mocks['./windows'].windows = saved
}

function checkVideo() {
  assert.deepEqual(pip.restingRect(16 / 9), { x: 10, y: 34, width: 224, height: 126 })
  assert.deepEqual(pip.restingRect(9 / 16), { x: 10, y: 34, width: 224, height: 398 })
  assert.deepEqual(pip.restingRect(9 / 32), { x: 10, y: 34, width: 224, height: 700 })
  for (const d of displays) {
    for (const aspect of [16 / 9, 21 / 9, 9 / 16, 9 / 32, 1 / 50, 50, 1, NaN]) {
      for (const size of [126, 300, 4000]) {
        settings.pipPlacement = { displayId: d.id, x: -2000, y: 3000, width: size, height: size }
        fits(pip.restingRect(aspect), d)
      }
    }
  }
  const remembered = settings.pipPlacement = { displayId: left.id, x: -1300, y: 90, width: 331, height: 331 }
  assert.deepEqual(pip.restingRect(21 / 9), { x: -1300, y: 90, width: 331, height: 142 })
  const win = new Panel(pip.restingRect(9 / 32))
  const view = new View()
  pip.overlay = { win, id: 17, view }
  pip.video = { nativeId: 2, aspect: 9 / 32 }
  pip.drag(view.webContents, 'start')
  const drag = pip.videoGesture.timer
  const removed = displays.splice(1, 1)[0]
  screen.emit('display-removed', {}, removed)
  assert(!intervals.has(drag))
  pip.drag(view.webContents, 'end')
  assert.equal(settings.pipPlacement, remembered)
  fits(win.getBounds(), primary)
  assert.deepEqual(win.getBounds(), video)
  assert.deepEqual(pip.restingRect(9 / 32, 'source'), { x: 10, y: 34, width: 224, height: 700 })
  pip.scale(view.webContents, 1.1)
  assert(pip.scaleSaveTimer)
  primary.workArea.height = 580
  screen.emit('display-metrics-changed', {}, primary, ['workArea'])
  assert.equal(pip.scaleSaveTimer, null)
  assert.equal(win.getBounds().height, 560)
  assert.deepEqual(win.getBounds(), video)
  fits(video, primary)
  assert.deepEqual(settings.pipPlacement, remembered)
  pip.video.aspect = 16 / 9
  win.setBounds({ x: 60, y: 40, width: 350, height: 197 })
  pip.drag(view.webContents, 'start')
  move(pip.videoGesture.timer, -160, 0)
  assert(video.x < 0)
  pip.drag(view.webContents, 'end')
  assert(pip.animTimer)
  const dropped = settings.pipPlacement
  assert.deepEqual(dropped, { x: 10, y: 40, width: 350, height: 197, displayId: primary.id })
  pip.scale(view.webContents, 1.1)
  assert.equal(pip.animTimer, null)
  const scale = pip.scaleSaveTimer
  assert(scale)
  pip.drag(view.webContents, 'end')
  assert.equal(pip.scaleSaveTimer, scale)
  pip.resize(view.webContents, 'start')
  assert.equal(pip.scaleSaveTimer, null)
  const resize = pip.videoGesture.timer
  pip.drag(view.webContents, 'end')
  assert(intervals.has(resize))
  screen.emit('display-metrics-changed', {}, primary, ['scaleFactor'])
  assert(!intervals.has(resize))
  pip.resize(view.webContents, 'end')
  assert.equal(settings.pipPlacement, dropped)
  fits(win.getBounds(), primary)
  assert.deepEqual(win.getBounds(), video)
  pip.resize(view.webContents, 'start', 'se')
  move(pip.videoGesture.timer, 15, 0)
  pip.resize(view.webContents, 'end')
  assert.deepEqual(settings.pipPlacement, { x: 10, y: 34, width: 400, height: 225, displayId: primary.id })
  assert.deepEqual(win.getBounds(), video)
  pip.overlay = pip.video = null
  primary.workArea.height = 720
  displays.push(removed)
  screen.emit('display-added', {}, removed)
}

function checkCall() {
  const placement = settings.callPipPlacement = { displayId: left.id, x: -1800, y: -190, width: 920, height: 930 }
  const wc = pip.createDocumentWindow('detached', { webContents: contents(), width: 900, height: 900 }, '', popup)
  const { win, page, chrome } = pip.doc
  wc.emit('did-finish-load')
  wc.mainFrame.ipc.emit('document-pip-painted', { sender: wc, senderFrame: wc.mainFrame })
  assert(win.isVisible())
  const url = origin + '/notes'
  assert.deepEqual(wc.open({ url }), { action: 'deny' })
  assert.deepEqual(owner.created, { url, spaceId: 'call', afterTabId: 'detached', linkSource: 'detached' })
  assert.equal(focused.created, undefined)
  fits(win.getBounds(), left)
  pip.resize(chrome.webContents, 'start', 'e')
  const resize = pip.doc.resizeTimer
  displays.pop()
  screen.emit('display-removed', {}, left)
  assert(!intervals.has(resize))
  pip.resize(chrome.webContents, 'end')
  fits(win.getBounds(), primary)
  assert.deepEqual(win.least, { width: 900, height: 700 })
  assert.deepEqual(win.most, { width: 1260, height: 700 })
  assert.deepEqual(settings.callPipPlacement, placement)
  win.setBounds({ ...win.getBounds(), x: 1330, y: 110 })
  fits(win.getBounds(), portrait)
  assert.deepEqual(win.least, { width: 580, height: 900 })
  assert.deepEqual(win.most, { width: 580, height: 1180 })
  assert.equal(settings.callPipPlacement.displayId, portrait.id)
  wc.emit('content-bounds-updated', { preventDefault() {} }, { ...win.getBounds(), width: 3900, height: 4100 })
  fits(win.getBounds(), portrait)
  assert.deepEqual(page.bounds, { x: 4, y: 63, width: 572, height: 1113 })
  portrait.workArea = { x: 1280, y: 20, width: 1200, height: 600 }
  screen.emit('display-metrics-changed', {}, portrait, ['rotation', 'scaleFactor', 'bounds'])
  assert.deepEqual(win.least, { width: 900, height: 580 })
  assert.deepEqual(win.most, { width: 1180, height: 580 })
  fits(win.getBounds(), portrait)
  assert.deepEqual(page.bounds, { x: 4, y: 63, width: 892, height: 513 })
  pip.resize(chrome.webContents, 'start', 'e')
  move(pip.doc.resizeTimer, 50, 0)
  pip.resize(chrome.webContents, 'end')
  assert.equal(win.getBounds().width, 950)
  assert.deepEqual(settings.callPipPlacement, { ...win.getBounds(), displayId: portrait.id })
  win.close()
  assert.equal(pip.doc, null)
  screen.emit('display-metrics-changed', {}, portrait, ['bounds'])
}

async function checkStalledPlayer() {
  const { tabs } = mocks['./tabs']
  const pages = { paused: new View(), playing: new View() }
  const probes = []
  const opened = []
  let release
  const pending = new Promise(resolve => { release = resolve })
  const size = { width: 640, height: 360 }
  for (const [id, page] of Object.entries(pages)) {
    page.webContents.isCrashed = () => false
    const frame = page.webContents.mainFrame
    frame.framesInSubtree = [frame]
    frame.executeJavaScript = async () => {
      probes.push(id)
      return id === 'paused' ? pending : size
    }
  }
  native.findPip = () => 42
  tabs.liveTabIds = () => Object.keys(pages)
  tabs.view = id => pages[id]
  pip.begin = id => {
    opened.push(id)
    pip.video = { tabId: id }
  }
  const first = pip.adopt()
  await pip.adopt()
  assert.deepEqual(opened, ['playing'], 'A stalled frame must not block adoption on the next watcher tick')
  assert.deepEqual(probes, ['paused', 'playing'])
  release(size)
  await first
  assert.deepEqual(opened, ['playing'], 'Late results must not take over controls')
  probes.length = 0
  pip.video = null
  pip.pageChanged('playing', true)
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(probes, ['playing'], 'An explicit player event should not scan unrelated tabs')
}

// Watcher ticks land in the middle of a scan. Each frame answers slower than the last tab can be reached in one tick.
async function checkOwnerScan() {
  const { tabs } = mocks['./tabs']
  const saved = { ...tabs }
  const { windows } = mocks['./windows']
  const pages = {}
  const opened = []
  let probes = 0, ticks = 0, owner = 'tab29'
  for (let n = 0; n < 30; n++) {
    const page = pages['tab' + n] = new View()
    page.webContents.isCrashed = () => false
    page.webContents.mainFrame.framesInSubtree = Array.from({ length: 4 }, (_, i) => ({
      isDestroyed: () => false,
      async executeJavaScript() {
        if (++probes % 20 === 0 && ++ticks < 40) pip.watch()
        await null
        return i === 3 && owner === 'tab' + n ? { width: 640, height: 360 } : null
      }
    }))
  }
  Object.assign(tabs, { hasLiveTabs: () => true, liveTabIds: () => Object.keys(pages), view: id => pages[id] })
  windows.all = () => []
  pip.video = null
  pip.begin = id => {
    opened.push(id)
    pip.video = { tabId: id }
  }
  const settle = async () => { for (let i = 0; i < 40; i++) await new Promise(resolve => setImmediate(resolve)) }
  native.findPip = () => 43
  pip.watch()
  await settle()
  assert.deepEqual(opened, ['tab29'], 'The embedded player in the last tab was never adopted')
  assert.equal(probes, 120, 'A watcher tick restarted a scan in progress')

  // A tab that has played is asked first.
  const get = tabs.get
  tabs.get = id => ({ ...get(id), media: id === owner ? { playing: true } : null })
  pip.video = null
  native.findPip = () => null
  pip.watch()
  native.findPip = () => 44
  probes = 0
  pip.watch()
  await settle()
  assert.equal(opened.length, 2)
  assert.equal(probes, 4)

  // Nobody can claim this one. Stop asking every page all the time.
  owner = null
  pip.video = null
  native.findPip = () => 45
  probes = 0
  for (let ms = 0; ms < 60000; ms += 150) {
    pip.watch()
    await new Promise(resolve => setImmediate(resolve))
    skew += 150
  }
  assert(probes >= 480 && probes <= 1200, 'Probed ' + probes + ' times in a minute')

  // A replacement is not held back by the wait for the last one.
  owner = 'tab29'
  native.findPip = () => 46
  pip.watch()
  await settle()
  assert.equal(opened.length, 3)

  // A renderer that never answers holds up the others once, and its late answer still counts.
  let answer
  const [, , , player] = pages.tab29.webContents.mainFrame.framesInSubtree
  player.executeJavaScript = () => new Promise(resolve => { answer = resolve })
  pip.video = null
  native.findPip = () => 47
  await pip.adopt()
  assert.equal(opened.length, 3)
  answer({ width: 640, height: 360 })
  await settle()
  assert.equal(opened.length, 4)
  pip.video = null
  native.findPip = () => null
  Object.assign(tabs, saved)
  delete windows.all
}

function checkIdleWatch() {
  const { tabs } = mocks['./tabs']
  const saved = { ...tabs }
  const { windows } = mocks['./windows']
  const page = { id: 'page', url: origin }
  const win = { ...browser(primary, 7), lostFocus: false, shownTabIds: () => ['page'], isSharedPreview: () => false }
  win.win.showInactive()
  windows.all = () => [win]
  Object.assign(tabs, { hasLiveTabs: () => true, liveState: () => undefined, liveTabIds: () => ['page'], get: () => page })
  native.occluded = () => false
  const tick = () => {
    clearTimeout(pip.watchTimer)
    pip.watchTimer.callback()
    return pip.watchTimer.ms
  }
  assert.equal(tick(), 1000, 'Nothing is playing')
  const changed = () => { for (const fn of storeListeners) fn({ set: {}, entries: { tabs: { page } } }) }
  page.media = { playing: true, hasVideo: true }
  changed()
  assert.equal(pip.watchTimer.ms, 150, 'Playback must bring the close watch back at once')
  assert.equal(tick(), 150)
  // A paused player can still be popped out from its frame.
  page.media.playing = false
  assert.equal(tick(), 150)
  page.media = null
  assert.equal(tick(), 1000)
  native.findPip = () => 48
  assert.equal(tick(), 150, 'A pop-out waiting for its page')
  native.findPip = () => null
  assert.equal(tick(), 1000)
  Object.assign(tabs, saved)
  delete windows.all
}

async function run() {
  pip.init()
  try {
    checkSourceWindow()
    checkClosedOwner()
    checkVideo()
    checkCall()
    await checkStalledPlayer()
    await checkOwnerScan()
    checkIdleWatch()
  } finally {
    pip.doc?.win.close()
    app.emit('will-quit')
  }
  assert.deepEqual(screen.eventNames(), [])
  assert.equal(intervals.size, 0)
  assert.equal(storeListeners.size, 0)
  assert.equal(pip.watchTimer, null)
  console.log('Video and document PiP passed display, source-window, stalled-frame, owner scan and idle watch checks')
}
run().catch(error => {
  console.error(error)
  process.exitCode = 1
})
