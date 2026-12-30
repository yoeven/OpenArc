// Synthetic first-install check. No CDM, credentials, network request or media license.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const ts = require('typescript')

const system = 'com.widevine.alpha'
const missing = { name: 'NotSupportedError' }
const tick = () => new Promise(resolve => setImmediate(resolve))
const script = name => ts.transpileModule(readFileSync('src/' + name + '.ts', 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText
const main = script('main/widevine')
const preload = script('preload/widevine')

function startup({ updatesEnabled = true, disabledBySwitch = false } = {}) {
  const registration = Promise.withResolvers()
  const api = {}
  let handle
  const denied = new Set()
  let now = 1000
  const clock = { now: () => now }
  const components = { WIDEVINE_CDM_ID: 'widevine', updatesEnabled, status: () => ({ widevine: components.entry }) }
  const app = { commandLine: { hasSwitch: flag => flag === 'disable-component-update' && disabledBySwitch } }
  const notices = []
  const timers = new Map()
  const frames = new Map()
  const ipcMain = { handle(channel, handler) {
    assert.equal(channel, 'wait-for-widevine')
    handle = handler
  } }
  const webFrameMain = { fromFrameToken(id, token) {
    const frame = frames.get(token)
    return frame?.processId === id ? frame : null
  } }
  Function('exports', 'require', 'Date', 'setTimeout', 'clearTimeout', main)(api, () => ({ app, components, ipcMain, webFrameMain, webContents: { fromId: id => id === page.id ? page : undefined } }), clock, (fire, delay) => {
    const key = { fire }
    timers.set(key, now + delay)
    return key
  }, token => timers.delete(token))
  function advance(ms) {
    now += ms
    for (const [key, due] of timers) if (due <= now && timers.delete(key)) key.fire()
  }
  const top = { isDestroyed: () => false, origin: 'https://example.invalid', processId: 7, frameToken: 't', frameTreeNodeId: 1 }
  top.top = top
  const page = { id: 123, mainFrame: top, isDestroyed: () => false }
  api.watchWidevine(registration.promise, (_page, origin) => !denied.has(origin) && origin !== 'https://blocked.invalid', (message, matches) => {
    if (matches(page)) notices.push(message)
  })
  return {
    top, page, api, advance, notices, frames, timers, components, clock, deny: (origin = 'https://player.invalid') => denied.add(origin),
    request(frame = top) {
      if (frame) frames.set(frame.frameToken, frame)
      return handle({ sender: page, senderFrame: frame })
    },
    install: registration.resolve
  }
}

const video = () => ({ contentType: 'video/mp4; codecs="avc1.42E01E"' })
const config = () => [{ videoCapabilities: [video()] }]
const query = () => ({ type: 'media-source', video: video(), keySystemConfiguration: { keySystem: system } })

function frame(gate, { child, secure = true, policy = true, installing = true, origin = gate.top.origin, delivery } = {}) {
  let loaded = false
  const counts = { access: 0, decode: 0, wait: 0 }
  class MediaCapabilities {
    async decodingInfo(input) {
      if (this !== navigator.mediaCapabilities || !input?.video) throw new TypeError()
      counts.decode++
      return { supported: !input.keySystemConfiguration || (input.keySystemConfiguration.keySystem === system && loaded), codec: input.video.contentType }
    }
  }
  class Navigator {
    async requestMediaKeySystemAccess(name, configurations) {
      if (this !== navigator || !configurations?.length) throw new TypeError()
      const codec = configurations[0].videoCapabilities[0].contentType
      counts.access++
      if (codec === 'denied') throw new DOMException('Denied', 'SecurityError')
      if (!loaded || name !== system || codec === 'unsupported') throw new DOMException('Unsupported', 'NotSupportedError')
      return { keySystem: name, codec }
    }
  }
  const navigator = new Navigator()
  navigator.mediaCapabilities = new MediaCapabilities()
  const originals = [Navigator.prototype.requestMediaKeySystemAccess, MediaCapabilities.prototype.decodingInfo]
  const ipcRenderer = { async invoke(channel) {
    assert.equal(channel, 'wait-for-widevine')
    counts.wait++
    if (delivery) await delivery
    return gate.request(child ? { ...gate.top, origin, frameToken: 'c', frameTreeNodeId: 2 } : gate.top)
  } }
  const contextBridge = { executeInMainWorld({ func, args }) {
    Function('Navigator', 'navigator', 'MediaCapabilities', 'Date', 'wait', '(' + func.toString() + ')(wait)')(Navigator, navigator, MediaCapabilities, gate.clock, ...args)
  } }
  const api = {}
  const tabInit = () => {
    assert(!child, 'An embed must not make a blocking startup call')
    return { installingWidevine: installing }
  }
  Function('exports', 'require', 'window', 'navigator', 'location', 'document', 'process', preload)(
    api, key => key === 'electron' ? { ipcRenderer, contextBridge } : { tabInit },
    { isSecureContext: secure }, navigator, { protocol: 'https:' }, { featurePolicy: { allowsFeature: name => name === 'encrypted-media' && policy } },
    { isMainFrame: !child, argv: installing ? ['--openarc-installing-widevine'] : [] }
  )
  api.prepareWidevine()
  return {
    counts, navigator, activate: () => { loaded = true },
    access: (value = config()) => navigator.requestMediaKeySystemAccess(system, value),
    decode: value => navigator.mediaCapabilities.decodingInfo(value),
    restored: () => assert.deepEqual([Navigator.prototype.requestMediaKeySystemAccess, MediaCapabilities.prototype.decodingInfo], originals)
  }
}

async function earlyPlayer() {
  const gate = startup()
  const page = frame(gate)
  const embed = frame(gate, { child: true, origin: 'https://player.invalid' })
  const configs = config()
  const input = query()
  const access = page.access(configs)
  const decoding = page.decode(input)
  const embedded = embed.access()
  configs[0].videoCapabilities[0].contentType = input.video.contentType = 'changed'
  await tick()
  assert.deepEqual(page.counts, { access: 1, decode: 1, wait: 1 })
  assert.equal(embed.counts.wait, 1)
  page.activate()
  embed.activate()
  gate.install(true)
  assert.equal((await access).codec, video().contentType)
  assert.deepEqual(await decoding, { supported: true, codec: video().contentType })
  assert.equal((await embedded).keySystem, system)
  assert.deepEqual(page.counts, { access: 2, decode: 2, wait: 1 })
  page.restored()
  embed.restored()
  assert.equal(gate.timers.size, 0)
  assert.equal(gate.api.installingWidevine, false)
  assert.equal(gate.notices.length, 0)
}

async function completionRace() {
  for (const result of ['ready', 'failed', 'revoked', 'replaced']) {
    const gate = startup()
    const delivery = Promise.withResolvers()
    const page = frame(gate, { delivery: delivery.promise })
    const access = page.access().catch(e => e.name)
    const decoding = page.decode(query())
    await tick()
    assert.equal(page.counts.wait, 1)
    gate.advance(10)
    if (result === 'revoked') gate.deny(gate.top.origin)
    if (result === 'replaced') gate.page.mainFrame = { ...gate.top, frameToken: 'new' }
    page.activate()
    gate.install(result !== 'failed')
    await tick()
    gate.advance(10)
    delivery.resolve()
    assert.equal((await decoding).supported, result === 'ready', result)
    if (result === 'ready') assert.equal((await access).keySystem, system)
    else assert.equal(await access, missing.name)
    page.restored()
    assert.equal(gate.timers.size, 0)
    assert.equal(gate.notices.length, 0)
    // A subframe can inherit the startup argument long after the component is ready.
    const late = frame(gate, { child: true })
    await assert.rejects(late.access(), missing)
    assert.equal(late.counts.access, 1)
  }
  const gate = startup()
  const delivery = Promise.withResolvers()
  const page = frame(gate, { delivery: delivery.promise })
  const early = page.decode(query())
  await tick()
  gate.advance(10)
  page.activate()
  gate.install(true)
  await tick()
  gate.advance(10)
  const late = assert.rejects(page.access([{ videoCapabilities: [{ contentType: 'unsupported' }] }]), missing)
  await tick()
  delivery.resolve()
  await late
  assert.equal((await early).supported, true)
  assert.deepEqual(page.counts, { access: 1, decode: 2, wait: 1 })
}

async function componentState() {
  for (const options of [{ updatesEnabled: false }, { disabledBySwitch: true }]) {
    const gate = startup(options)
    assert.match(gate.api.widevineStatus(), /Not installed.*disabled/)
    const page = frame(gate)
    await assert.rejects(page.access(), missing)
    assert.equal(gate.timers.size, 0)
    gate.components.entry = { status: 'up-to-date', version: '4.10.0.0' }
    assert.match(gate.api.widevineStatus(), /Installed \(4\.10\.0\.0\).*disabled/)
    assert.equal(gate.components.updatesEnabled, options.updatesEnabled ?? true)
    const installed = frame(gate)
    const access = installed.access()
    await tick()
    installed.activate()
    gate.install(true)
    assert.equal((await access).keySystem, system)
    assert.equal(gate.timers.size, 0)
  }
  const gate = startup()
  assert.equal(gate.api.widevineStatus(), 'Installing…')
  gate.install(false)
  await tick()
  assert.match(gate.api.widevineStatus(), /Check your connection/)
  gate.components.entry = { status: 'new', version: '4.10.0.0' }
  assert.equal(gate.api.widevineStatus(), 'Installed (4.10.0.0)')
  delete gate.components.WIDEVINE_CDM_ID
  assert.equal(gate.api.widevineStatus(), null)
}

async function passthrough() {
  const gate = startup()
  for (const options of [{ secure: false }, { policy: false }, { installing: false }, { child: true, installing: false }]) frame(gate, options).restored()
  const page = frame(gate)
  await assert.rejects(page.navigator.requestMediaKeySystemAccess.call({}, system, config()), TypeError)
  await assert.rejects(page.access([]), TypeError)
  await assert.rejects(page.decode({}), TypeError)
  await assert.rejects(page.access([{ videoCapabilities: [{ contentType: 'denied' }] }]), { name: 'SecurityError' })
  await assert.rejects(page.navigator.requestMediaKeySystemAccess('other', config()), missing)
  assert.equal((await page.decode({ video: video() })).supported, true)
  assert.equal((await page.decode({ ...query(), keySystemConfiguration: { keySystem: 'other' } })).supported, false)
  let reads = 0
  await assert.rejects(page.access([{ get videoCapabilities() {
    reads++
    return [video()]
  } }]), missing)
  assert.equal(reads, 1)
  assert.equal(page.counts.wait, 0)
  assert.equal(gate.request(null), false)
  assert.equal(gate.request({ ...gate.top, detached: true }), false)
  assert.equal(gate.request({ ...gate.top, top: {} }), false)
  assert.equal(gate.request({ ...gate.top, origin: 'openarc://settings' }), false)
  const blocked = frame(gate, { child: true, origin: 'https://blocked.invalid' })
  await assert.rejects(blocked.access(), missing)
  assert.equal(blocked.counts.access, 1)
  page.activate()
  assert.equal((await page.access()).keySystem, system)
  assert.equal(page.counts.wait, 0)
  page.restored()
  gate.install(true)
}

async function unavailable() {
  for (const late of [false, true]) {
    const gate = startup()
    const page = frame(gate)
    const access = assert.rejects(page.access(), missing)
    const decoding = page.decode(query())
    await tick()
    if (late) gate.advance(15 * 60_000)
    else gate.install(false)
    await access
    assert.equal((await decoding).supported, false)
    assert.deepEqual(page.counts, { access: 1, decode: 1, wait: 1 })
    assert.equal(gate.timers.size, 0)
    assert.match(gate.notices.at(-1), late ? /taking longer/ : /failed/)
    page.restored()
    if (late) {
      assert.equal(gate.api.installingWidevine, true)
      assert.equal(gate.request(), false)
      gate.install(true)
      await tick()
      assert.match(gate.notices.at(-1), /Reload/)
      assert.equal(gate.api.installingWidevine, false)
    }
  }
  const gate = startup()
  const page = frame(gate)
  const unsupported = assert.rejects(page.access([{ videoCapabilities: [{ contentType: 'unsupported' }] }]), missing)
  await tick()
  page.activate()
  gate.install(true)
  await unsupported
  assert.equal(page.counts.access, 2)
}

async function delayed() {
  const gate = startup()
  gate.advance(20 * 60_000)
  assert.equal(gate.timers.size, 0)
  const page = frame(gate)
  const access = page.access()
  await tick()
  gate.advance(4900)
  assert.deepEqual(gate.notices, [])
  gate.advance(100)
  assert.match(gate.notices[0], /Installing/)
  gate.advance(9 * 60_000)
  const late = frame(gate)
  const another = late.access()
  await tick()
  assert.equal(gate.timers.size, 1)
  assert.equal(gate.notices.length, 1)
  page.activate()
  late.activate()
  gate.install(true)
  for (const probe of [access, another]) assert.equal((await probe).keySystem, system)
  page.restored()
  late.restored()
  assert.equal(gate.timers.size, 0)
}

async function independentFrames() {
  for (const childFirst of [false, true]) {
    const gate = startup()
    const child = { ...gate.top, origin: 'https://player.invalid', frameToken: 'child', frameTreeNodeId: 2 }
    const first = gate.request(childFirst ? child : gate.top)
    const second = gate.request(childFirst ? gate.top : child)
    assert.equal(gate.request(), childFirst ? second : first)
    gate.deny(child.origin)
    gate.advance(5000)
    assert.equal(gate.notices.length, 1)
    gate.install(true)
    const readyAt = gate.clock.now()
    assert.deepEqual(await Promise.all([first, second]), childFirst ? [false, readyAt] : [readyAt, false])
  }
  const gate = startup()
  const request = gate.request({ ...gate.top, frameToken: 'gone', frameTreeNodeId: 2 })
  gate.frames.delete('gone')
  gate.advance(5000)
  assert.equal(gate.notices.length, 0)
  gate.install(true)
  assert.equal(await request, false)
}

async function invalidation() {
  for (const reason of ['permission', 'navigation', 'destroyed', 'origin', 'child']) {
    const gate = startup()
    const embed = frame(gate, { child: true, origin: 'https://player.invalid' })
    const rejected = assert.rejects(embed.access(), missing)
    await tick()
    if (reason === 'permission') gate.deny()
    if (reason === 'navigation') gate.page.mainFrame = { ...gate.top, frameToken: 'replacement' }
    if (reason === 'destroyed') gate.page.isDestroyed = () => true
    if (reason === 'origin') gate.frames.get('c').origin = 'https://other.invalid'
    if (reason === 'child') gate.frames.delete('c')
    embed.activate()
    gate.install(true)
    await rejected
    assert.equal(embed.counts.access, 1)
    embed.restored()
  }
  const gate = startup()
  const request = gate.request()
  gate.advance(15 * 60_000)
  assert.equal(await request, false)
  gate.page.mainFrame = { ...gate.top, frameToken: 'replacement' }
  gate.install(true)
  await tick()
  assert(!gate.notices.some(n => /Reload/.test(n)))
}

const watchdog = setTimeout(() => assert.fail('Capability query did not settle'), 5000)
Promise.all([earlyPlayer(), completionRace(), componentState(), passthrough(), unavailable(), delayed(), independentFrames(), invalidation()]).then(() => {
  clearTimeout(watchdog)
  console.log('Widevine first-install capability, completion race, component status, frame, timeout and failure checks passed')
})
