// Runs the browser-control extension (ext-control) in a browser over CDP: every chrome.privacy and
// chrome.accessibilityFeatures setting (what it says, takes and refuses), image animation under each animation policy,
// chrome.webAuthenticationProxy answering a page's WebAuthn requests, and what chrome.downloads.download sends a server.
// Usage: CFT=<binary> node control.mjs chrome <out.json>   starts Chrome for Testing headless itself
//        OA_PROFILE=<test profile> node control.mjs openarc <cdp-port> <out.json>  an OpenArc test instance with ext-control installed (OA_EXT=ext-control sh openarc.sh)
//        node control.mjs --diff <chrome.json> <openarc.json>
// ONLY=settings,animation,sandbox,prediction,proxy,downloads runs some of the parts.
import { spawn } from 'node:child_process'
import { commandChannel, fixtureDebugger } from './debugger.mjs'
import { chromeBinary, chromeProfile, requireFixture, remoteSessionSignals } from './fixture.mjs'
import { createHash } from 'node:crypto'
import { cpSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const [, , mode, a, b] = process.argv
const only = process.env.ONLY ? process.env.ONLY.split(',') : null
const part = (name) => !only || only.includes(name)
const sections = ['settings', 'animation', 'prediction', 'proxy', 'downloads']
if (only?.some(name => !sections.includes(name) && name !== 'sandbox' && !(name === 'timeout' && part('proxy')))) {
  throw Error('Invalid ONLY selection. Use ' + sections.join(', ') + ', sandbox or proxy,timeout')
}
if (mode === '--diff') {
  const [x, y] = [a, b].map((file) => JSON.parse(readFileSync(file, 'utf8')))
  for (const report of [x, y]) {
    if (report.failed) throw Error('Incomplete control run')
    for (const section of sections) {
      if (!part(section)) delete report[section]
      else if (!Object.keys(report[section] ?? {}).length) throw Error('Missing control results for ' + section)
    }
    // Each browser's behavior with no extension in the way is informational.
    if (part('sandbox') && !report.own?.sandbox) throw Error('Missing sandbox measurements')
    delete report.own
  }
  // The slow part is in a report only when it was asked for.
  if (only?.includes('timeout') && !y.slow) throw Error('Missing timeout measurements')
  if (!x.slow || !y.slow || (only && !part('timeout'))) for (const report of [x, y]) delete report.slow
  if (only && !sections.some(part)) {
    console.log('Sandbox measurements collected. No comparable extension controls selected.')
    process.exit(0)
  }
  let differences = 0
  const walk = (p, q, path) => {
    if (p && q && typeof p === 'object' && typeof q === 'object' && !Array.isArray(p) && !Array.isArray(q)) {
      for (const key of new Set([...Object.keys(p), ...Object.keys(q)])) walk(p[key], q[key], path ? `${path}.${key}` : key)
    } else if (JSON.stringify(p) !== JSON.stringify(q)) {
      differences++
      console.log(`${path}\n    first:  ${JSON.stringify(p)}\n    second: ${JSON.stringify(q)}`)
    }
  }
  walk(x, y, '')
  console.log(differences ? `\n${differences} differences` : 'the same')
  process.exit(differences ? 1 : 0)
}

const HERE = dirname(fileURLToPath(import.meta.url))
const ID = 'idedkfnfibodckikdebehomgmakcigjp'
const BASE = 'http://127.0.0.1:9479'
const SITE = 'http://localhost:9479'
const chromeMode = mode === 'chrome'
const out = chromeMode ? a : b
if (!['chrome', 'openarc'].includes(mode) || !out) throw Error('Choose chrome or openarc and a report path')
const binary = chromeMode ? chromeBinary(process.env.CFT) : null
const profile = chromeMode ? chromeProfile() : requireFixture(process.env.OA_PROFILE, 'ext-control')

let write
let child
const { got, close, send } = commandChannel(text => write(text))
if (chromeMode) {
  child = spawn(binary, ['--headless=new', '--use-mock-keychain', '--password-store=basic', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--mute-audio', '--disable-background-networking', 'about:blank'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] })
  process.once('exit', () => child.kill())
  child.once('exit', close)
  let buffer = ''
  child.stdio[4].on('data', (data) => {
    buffer += data
    for (let i = buffer.indexOf('\0'); i >= 0; i = buffer.indexOf('\0')) {
      got(buffer.slice(0, i))
      buffer = buffer.slice(i + 1)
    }
  })
  write = (text) => child.stdio[3].write(text + '\0')
  await sleep(1500)
} else {
  const { cdp } = fixtureDebugger(a, 'ext-control', { chrome: false, profile })
  const { webSocketDebuggerUrl } = await (await cdp.request('version')).json()
  const ws = cdp.connect(webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('cannot reach the test instance')) })
  ws.onmessage = (m) => got(m.data)
  ws.onclose = close
  write = (text) => ws.send(text)
}
const targets = async () => (await send('Target.getTargets')).targetInfos
const find = async (test, what, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    const t = (await targets()).find(test)
    if (t) return t
    await sleep(250)
  }
  if (what) throw new Error(`${what} not found`)
  return null
}
const attach = async (target) => (await send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId
const evaluate = async (session, expression, timeout) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, session, timeout)
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
  return r.result.value
}

// What the web page under test calls.
const IN_PAGE = `(() => {
  const B = (s) => Uint8Array.from(s, (c) => c.charCodeAt(0))
  const show = (c) => c && {
    json: c.toJSON ? c.toJSON() : 'no toJSON', is: Object.prototype.toString.call(c), responseIs: Object.prototype.toString.call(c.response), attachment: c.authenticatorAttachment, type: c.type, rawId: c.rawId.byteLength,
    transports: c.response.getTransports ? c.response.getTransports() : null, alg: c.response.getPublicKeyAlgorithm ? c.response.getPublicKeyAlgorithm() : null,
    publicKey: c.response.getPublicKey ? (c.response.getPublicKey() ? c.response.getPublicKey().byteLength : null) : null,
    authData: c.response.getAuthenticatorData ? c.response.getAuthenticatorData().byteLength : c.response.authenticatorData ? c.response.authenticatorData.byteLength : null,
    attestation: c.response.attestationObject ? c.response.attestationObject.byteLength : null, clientData: new TextDecoder().decode(c.response.clientDataJSON),
    signature: c.response.signature ? c.response.signature.byteLength : null, userHandle: c.response.userHandle ? new TextDecoder().decode(c.response.userHandle) : null, ext: c.getClientExtensionResults()
  }
  const attempt = (make) => { try { return make().then((c) => ({ ok: show(c) }), (e) => ({ error: e.name + ': ' + e.message })) } catch (e) { return Promise.resolve({ threw: e.name + ': ' + e.message }) } }
  const stop = (after) => { if (!after) return undefined; const a = new AbortController(); setTimeout(() => a.abort(), after); return a.signal }
  window.oaB = B
  window.oaCreate = (more = {}, abortAfter) => attempt(() => navigator.credentials.create({ publicKey: { challenge: B('challenge-1'), rp: { name: 'Conf RP' }, user: { id: B('user-1'), name: 'user@conf', displayName: 'Conf User' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], ...more }, signal: stop(abortAfter) }))
  window.oaGet = (more = {}, abortAfter, mediation) => attempt(() => navigator.credentials.get({ publicKey: { challenge: B('challenge-2'), ...more }, signal: stop(abortAfter), ...(mediation ? { mediation } : {}) }))
  window.oaPlain = (make) => make().then((v) => ({ ok: v }), (e) => ({ error: e.name + ': ' + e.message }))
  return true
})()`
const RICH_CREATE = `{ rp: { id: 'localhost', name: 'Conf RP' }, timeout: 30000, attestation: 'direct', hints: ['security-key'], authenticatorSelection: { authenticatorAttachment: 'cross-platform', residentKey: 'required', requireResidentKey: true, userVerification: 'required' }, excludeCredentials: [{ type: 'public-key', id: oaB('cred-x'), transports: ['usb', 'nfc'] }], extensions: { credProps: true } }`
const RICH_GET = `{ rpId: 'localhost', timeout: 20000, userVerification: 'discouraged', hints: ['client-device'], allowCredentials: [{ type: 'public-key', id: oaB('cred-x'), transports: ['internal'] }, { type: 'public-key', id: oaB('cred-y') }] }`

const report = { own: {} }
try {
  if (chromeMode) {
    await send('Extensions.loadUnpacked', { path: join(HERE, 'ext-control') })
    // The same extension under another id: Chrome names an extension with no key after the folder it is in.
    const second = join(profile, 'control-second')
    cpSync(join(HERE, 'ext-control'), second, { recursive: true })
    const manifest = JSON.parse(readFileSync(join(second, 'manifest.json'), 'utf8'))
    delete manifest.key
    writeFileSync(join(second, 'manifest.json'), JSON.stringify(manifest))
    await send('Extensions.loadUnpacked', { path: second })
    // Chrome turns an unpacked extension off some seconds after it starts unless developer mode is on.
    const { targetId } = await send('Target.createTarget', { url: 'chrome://extensions/' })
    await sleep(1200)
    const settings = await attach({ targetId })
    await evaluate(settings, `(async () => { await chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }); for (const info of await chrome.developerPrivate.getExtensionsInfo()) if (info.state !== 'ENABLED') await chrome.management.setEnabled(info.id, true) })()`)
    await send('Target.closeTarget', { targetId })
    await sleep(1000)
  }
  const isWorker = (t) => t.type === 'service_worker' && t.url.endsWith('/control-sw.js')
  const worker = await attach(await find((t) => isWorker(t) && t.url.includes(ID), 'the worker of ext-control'))
  // A worker with a debugger on it does not go to sleep: the second extension's has nothing else to keep it up.
  const otherWorker = await find((t) => isWorker(t) && !t.url.includes(ID), null, 12)
  const second = otherWorker ? await attach(otherWorker) : null
  const pageTab = await evaluate(worker, 'oaOpenPage()')
  const page = await attach(await find((t) => t.url === `chrome-extension://${ID}/page.html`, 'page.html of ext-control'))
  const ext = (expression, timeout) => evaluate(page, expression, timeout)
  for (let i = 0; i < 40 && (await ext('typeof window.oaSettings')) !== 'function'; i++) await sleep(250)
  const save = () => writeFileSync(out, JSON.stringify(report, null, 1))

  if (part('settings')) {
    report.settings = await ext('oaSettings()', 180000)
    save()
  }

  if (part('animation')) {
    // An animated picture under each animation policy: how many different frames show early on, and a second later.
    const NAME = 'accessibilityFeatures.animationPolicy'
    const tab = await ext(`oaOpen('${BASE}/anim', true)`)
    const web = await attach(await find((t) => t.url === `${BASE}/anim` && t.type !== 'tab', 'the animation tab'))
    const frames = async (ms) => {
      const seen = new Set()
      for (const end = Date.now() + ms; Date.now() < end; ) {
        seen.add((await send('Page.captureScreenshot', { format: 'png', clip: { x: 8, y: 8, width: 16, height: 16, scale: 1 } }, web)).data)
        await sleep(30)
      }
      return seen.size
    }
    const watch = async () => {
      await ext(`oaGo(${tab})`)
      // The picture runs for three seconds: one that plays once is moving now and still by then.
      const moving = (await frames(600)) > 1
      await sleep(3200)
      return { movingAtFirst: moving, movingLater: (await frames(600)) > 1 }
    }
    report.animation = {}
    for (const policy of ['none', 'once', 'allowed']) report.animation[policy] = { set: await ext(`oaSet('${NAME}', '${policy}')`), shows: await watch() }
    report.animation.cleared = { set: await ext(`oaClear('${NAME}')`), shows: await watch() }
    await ext(`chrome.tabs.remove(${tab})`)
    await ext(`oaActivate(${pageTab})`)
    save()
  }

  if (part('sandbox')) {
    // The Privacy Sandbox as a page meets it: which of its APIs are there, and what they answer.
    const tab = await ext(`oaOpen('${SITE}/plain?sandbox', true)`)
    const web = await attach(await find((t) => t.url === `${SITE}/plain?sandbox` && t.type !== 'tab', 'the Privacy Sandbox tab'))
    const LOOK = `(async () => {
      const call = async (make) => { try { const v = await make(); return { ok: Array.isArray(v) ? v.length : v === undefined ? null : typeof v } } catch (e) { return { error: e.name + ': ' + e.message } } }
      const allowed = (f) => { try { return document.featurePolicy.allowsFeature(f) } catch (e) { return 'no featurePolicy' } }
      return {
        topics: { there: 'browsingTopics' in document, allowed: allowed('browsing-topics'), call: 'browsingTopics' in document ? await call(() => document.browsingTopics()) : null },
        fledge: { there: 'joinAdInterestGroup' in navigator, allowed: allowed('join-ad-interest-group'), call: 'joinAdInterestGroup' in navigator ? await call(() => navigator.joinAdInterestGroup({ owner: location.origin, name: 'conf', lifetimeMs: 60000 })) : null },
        adMeasurement: { there: 'attributionSrc' in HTMLAnchorElement.prototype, allowed: allowed('attribution-reporting') },
        relatedSets: { there: 'requestStorageAccessFor' in document }
      }
    })()`
    const NAMES = ['topicsEnabled', 'fledgeEnabled', 'adMeasurementEnabled', 'relatedWebsiteSetsEnabled']
    const S = (report.own.sandbox = { atFirst: await evaluate(web, LOOK) })
    for (const name of NAMES) await ext(`oaSet('privacy.websites.${name}', false)`)
    await ext(`oaGo(${tab})`)
    S.off = await evaluate(web, LOOK)
    for (const name of NAMES) await ext(`oaClear('privacy.websites.${name}')`)
    await ext(`chrome.tabs.remove(${tab})`)
    await ext(`oaActivate(${pageTab})`)
    save()
  }

  if (part('prediction')) {
    // What a page's hints come to while the browser may predict, and while an extension has turned that off.
    const NAME = 'privacy.network.networkPredictionEnabled'
    const asked = async (k) => {
      const r = await (await fetch(`${BASE}/seen?k=${k}`)).json()
      return r ? { purpose: r.headers['sec-purpose'] ?? null } : null
    }
    const connections = async () => (await fetch(`${BASE}/connections`)).json()
    const tab = await ext(`oaOpen('${BASE}/plain?predict', true)`)
    const look = async (k) => {
      const before = await connections()
      await ext(`oaGo(${tab}, '${BASE}/predict?k=${k}')`)
      await sleep(2500)
      const out = { preconnected: (await connections()) > before, linkPrefetch: await asked(`${k}-link-prefetch`), rulesPrefetch: await asked(`${k}-rules-prefetch`), rulesPrerender: await asked(`${k}-rules-prerender`) }
      await ext(`oaGo(${tab}, '${BASE}/plain?predict')`)
      return out
    }
    const stamp = Date.now()
    report.prediction = { atFirst: await look(`p${stamp}a`), set: await ext(`oaSet('${NAME}', false)`), off: await look(`p${stamp}b`), cleared: await ext(`oaClear('${NAME}')`), after: await look(`p${stamp}c`) }
    await ext(`chrome.tabs.remove(${tab})`)
    await ext(`oaActivate(${pageTab})`)
    save()
  }

  if (part('proxy')) {
    const tab = await ext(`oaOpen('${SITE}/plain?webauthn', true)`)
    const web = await attach(await find((t) => t.url === `${SITE}/plain?webauthn` && t.type !== 'tab', 'the WebAuthn tab'))
    // A page asks for a credential only while it has the focus; a headless browser's page never does by itself.
    await send('Emulation.setFocusEmulationEnabled', { enabled: true }, web).catch(() => undefined)
    const inPage = async (expression) => {
      await evaluate(web, IN_PAGE)
      return evaluate(web, expression, 20000)
    }
    const round = async (plan, expression) => {
      await ext(`oaPlan(${JSON.stringify(plan)})`)
      const pageGot = await inPage(expression)
      return { page: pageGot, heard: await ext('oaHeard()') }
    }
    const P = (report.proxy = {})
    // Never fall back to a platform authenticator if a fixture loses its WebAuthn proxy.
    const attachProxy = async () => {
      const result = await ext('oaAttach()')
      if (result?.ok !== null) throw Error('Could not attach the synthetic WebAuthn proxy')
      return result
    }
    if (!chromeMode) report.own.uvpaaBefore = await inPage('oaPlain(() => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())')
    P.attach = await attachProxy()
    P.attachAgain = await attachProxy()
    P.create = await round({ how: 'ok' }, 'oaCreate()')
    P.createRich = await round({ how: 'ok' }, `oaCreate(${RICH_CREATE})`)
    P.createError = await round({ how: 'error' }, 'oaCreate()')
    P.createErrorNamed = await round({ how: 'error', name: 'InvalidStateError', message: 'already there' }, 'oaCreate()')
    P.createErrorOdd = await round({ how: 'error', name: 'ConfError', message: 'not a DOM name' }, 'oaCreate()')
    for (const how of ['unknown', 'twice', 'both']) P[`create_${how}`] = await round({ how }, 'oaCreate()')
    for (const how of ['bad', 'junk', 'neither']) P[`create_${how}`] = await round({ how }, 'oaCreate({}, 2500)')
    // How Chrome writes each part of a request down for the extension.
    const CREATE_SHAPES = {
      selectionEmpty: `{ authenticatorSelection: {} }`,
      selectionOld: `{ authenticatorSelection: { requireResidentKey: true } }`,
      selectionPlatform: `{ authenticatorSelection: { residentKey: 'preferred', authenticatorAttachment: 'platform', userVerification: 'discouraged' } }`,
      excludeBare: `{ excludeCredentials: [{ type: 'public-key', id: oaB('c1') }] }`,
      timeout5min: `{ timeout: 300000 }`,
      timeoutHuge: `{ timeout: 100000000 }`,
      timeoutTiny: `{ timeout: 1 }`,
      timeoutZero: `{ timeout: 0 }`,
      extensionsKey: `{ extensions: { appidExclude: 'http://localhost:9479', hmacCreateSecret: true, minPinLength: true, credentialProtectionPolicy: 'userVerificationRequired', enforceCredentialProtectionPolicy: true, credBlob: oaB('blob') } }`,
      extensionsPrf: `{ extensions: { prf: { eval: { first: oaB('salt-1'), second: oaB('salt-2') } }, largeBlob: { support: 'preferred' } } }`,
      extensionsPrfBare: `{ extensions: { prf: {}, credProps: false, unknownOne: 1 } }`,
      attestation: `{ attestation: 'enterprise', attestationFormats: ['packed'] }`,
      attestationIndirect: `{ attestation: 'indirect' }`,
      algorithms: `{ pubKeyCredParams: [{ type: 'public-key', alg: -8 }, { type: 'public-key', alg: -999 }] }`,
      noDisplayName: `{ user: { id: oaB('u'), name: 'n', displayName: '' } }`,
      hints: `{ hints: ['hybrid', 'client-device', 'bogus'] }`,
      hintsBogus: `{ hints: ['bogus'] }`,
      extensionsKeyOnly: `{ extensions: { hmacCreateSecret: true, minPinLength: true, credentialProtectionPolicy: 'userVerificationRequired', enforceCredentialProtectionPolicy: true, credBlob: oaB('blob') } }`,
      extensionsOff: `{ extensions: { hmacCreateSecret: false, minPinLength: false, credProps: false, enforceCredentialProtectionPolicy: false } }`,
      protectionOnly: `{ extensions: { credentialProtectionPolicy: 'userVerificationOptional' } }`,
      protectionWithList: `{ extensions: { credentialProtectionPolicy: 'userVerificationOptionalWithCredentialIDList', enforceCredentialProtectionPolicy: false } }`,
      largeBlobRequired: `{ authenticatorSelection: { residentKey: 'required' }, extensions: { largeBlob: { support: 'required' } } }`,
      excludeOrder: `{ excludeCredentials: [{ type: 'public-key', id: oaB('c1'), transports: ['internal', 'usb', 'weird', 'usb', 'cable'] }, { type: 'public-key', id: oaB('c2'), transports: ['weird'] }, { type: 'public-key', id: oaB('c3'), transports: [] }] }`,
      excludeOtherType: `{ excludeCredentials: [{ type: 'other', id: oaB('c1') }, { type: 'public-key', id: oaB('c2'), transports: ['ble'] }] }`,
      attestationBogus: `{ attestation: 'bogus' }`,
      noParams: `{ pubKeyCredParams: [] }`,
      paramsOtherType: `{ pubKeyCredParams: [{ type: 'other', alg: -7 }, { type: 'public-key', alg: -257 }] }`,
      selectionBogus: `{ authenticatorSelection: { residentKey: 'bogus', requireResidentKey: true, authenticatorAttachment: 'bogus', userVerification: 'bogus' } }`,
      rpNoId: `{ rp: { name: 'No id' } }`,
      challengeView: `{ challenge: new DataView(oaB('xchallenge-9y').buffer, 1, 11) }`
    }
    const GET_SHAPES = {
      verify: `{ userVerification: 'required' }`,
      timeout5min: `{ timeout: 300000 }`,
      timeoutTiny: `{ timeout: 1 }`,
      extensions: `{ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }], extensions: { prf: { eval: { first: oaB('salt-1') } }, largeBlob: { read: true }, getCredBlob: true } }`,
      extensionsByCredential: `{ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }], extensions: { prf: { evalByCredential: { 'Y3JlZC14': { first: oaB('salt-1') } } }, largeBlob: { write: oaB('blob') } } }`,
      appid: `{ extensions: { appid: 'https://localhost/appid.json' } }`,
      allowOrder: `{ allowCredentials: [{ type: 'public-key', id: oaB('c1'), transports: ['internal', 'usb', 'weird', 'usb'] }, { type: 'other', id: oaB('c2') }] }`,
      verifyBogus: `{ userVerification: 'bogus' }`,
      prfBoth: `{ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }], extensions: { prf: { eval: { first: oaB('salt-0') }, evalByCredential: { 'Y3JlZC14': { first: oaB('salt-1'), second: oaB('salt-2') } } } } }`,
      extensionsOff: `{ extensions: { getCredBlob: false, largeBlob: { read: false }, prf: {} } }`,
      hintsBogus: `{ hints: ['bogus'] }`,
      noRpId: `{}`
    }
    // What the browser refuses by itself, before the extension hears of it.
    const REFUSED = {
      createNoChallenge: `oaCreate({ challenge: undefined })`,
      createNoUser: `oaCreate({ user: undefined })`,
      createNoRpName: `oaCreate({ rp: {} })`,
      createNoParams: `oaCreate({ pubKeyCredParams: undefined })`,
      createUserIdLong: `oaCreate({ user: { id: new Uint8Array(65), name: 'n', displayName: 'd' } })`,
      createUserIdEmpty: `oaCreate({ user: { id: new Uint8Array(0), name: 'n', displayName: 'd' } })`,
      createChallengeText: `oaCreate({ challenge: 'text' })`,
      createPrfByCredential: `oaCreate({ extensions: { prf: { evalByCredential: { 'Y3JlZC14': { first: oaB('s') } } } } })`,
      createLargeBlobNoKey: `oaCreate({ extensions: { largeBlob: { support: 'required' } } })`,
      createLargeBlobRead: `oaCreate({ extensions: { largeBlob: { read: true } } })`,
      createLargeBlobBogus: `oaCreate({ extensions: { largeBlob: { support: 'bogus' } } })`,
      createCredBlobLong: `oaCreate({ extensions: { credBlob: new Uint8Array(40) } })`,
      createProtectionBogus: `oaCreate({ extensions: { credentialProtectionPolicy: 'bogus' } })`,
      createRpNotDomain: `oaCreate({ rp: { id: 'not a domain', name: 'x' } })`,
      createRpOtherHost: `oaCreate({ rp: { id: 'otherhost', name: 'x' } })`,
      createRpEmpty: `oaCreate({ rp: { id: '', name: 'x' } })`,
      createConditional: `oaPlain(() => navigator.credentials.create({ mediation: 'conditional', publicKey: { challenge: oaB('c'), rp: { name: 'r' }, user: { id: oaB('u'), name: 'n', displayName: 'd' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }).then((c) => !!c))`,
      createAlreadyAborted: `oaPlain(() => navigator.credentials.create({ signal: AbortSignal.abort(), publicKey: { challenge: oaB('c'), rp: { name: 'r' }, user: { id: oaB('u'), name: 'n', displayName: 'd' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }).then((c) => !!c))`,
      createAbortedWithReason: `oaPlain(() => navigator.credentials.create({ signal: AbortSignal.abort(new RangeError('mine')), publicKey: { challenge: oaB('c'), rp: { name: 'r' }, user: { id: oaB('u'), name: 'n', displayName: 'd' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }).then((c) => !!c))`,
      createAbortedNoUser: `oaPlain(() => navigator.credentials.create({ signal: AbortSignal.abort(), publicKey: { challenge: oaB('c'), rp: { name: 'r' }, pubKeyCredParams: [] } }).then((c) => !!c))`,
      createAbortedOtherSite: `oaPlain(() => navigator.credentials.create({ signal: AbortSignal.abort(), publicKey: { challenge: oaB('c'), rp: { id: 'example.com', name: 'r' }, user: { id: new Uint8Array(65), name: 'n', displayName: 'd' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }] } }).then((c) => !!c))`,
      getNoChallenge: `oaGet({ challenge: undefined })`,
      getRpOtherSite: `oaGet({ rpId: 'example.com' })`,
      getRpOtherHost: `oaGet({ rpId: 'otherhost' })`,
      getPrfByCredentialNoAllow: `oaGet({ extensions: { prf: { evalByCredential: { 'Y3JlZC14': { first: oaB('s') } } } } })`,
      getPrfByCredentialNotListed: `oaGet({ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }], extensions: { prf: { evalByCredential: { 'b3RoZXI': { first: oaB('s') } } } } })`,
      getPrfByCredentialBadKey: `oaGet({ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }], extensions: { prf: { evalByCredential: { '***': { first: oaB('s') } } } } })`,
      getLargeBlobBoth: `oaGet({ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }], extensions: { largeBlob: { read: true, write: oaB('x') } } })`,
      getLargeBlobWriteNoAllow: `oaGet({ extensions: { largeBlob: { write: oaB('x') } } })`,
      getLargeBlobWriteTwo: `oaGet({ allowCredentials: [{ type: 'public-key', id: oaB('cred-x') }, { type: 'public-key', id: oaB('cred-y') }], extensions: { largeBlob: { write: oaB('x') } } })`,
      getLargeBlobSupport: `oaGet({ extensions: { largeBlob: { support: 'required' } } })`,
      getMediationBogus: `oaGet({}, 0, 'bogus')`,
      getSilent: `oaGet({}, 2500, 'silent')`,
      getOptional: `oaGet({}, 2500, 'optional')`,
      getRequired: `oaGet({}, 2500, 'required')`,
      getAlreadyAborted: `oaPlain(() => navigator.credentials.get({ signal: AbortSignal.abort(), publicKey: { challenge: oaB('c') } }).then((c) => !!c))`,
      getPassword: `oaPlain(() => navigator.credentials.get({ password: true, mediation: 'silent' }))`,
      getNothing: `oaPlain(() => navigator.credentials.get())`,
      createNothing: `oaPlain(() => navigator.credentials.create())`,
      shapeOfCreate: `oaPlain(async () => ({ name: navigator.credentials.create.name, length: navigator.credentials.create.length, own: Object.getOwnPropertyNames(navigator.credentials).length, uvpaa: PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable.name, statics: Object.getOwnPropertyNames(PublicKeyCredential).sort() }))`
    }
    const shape = async (call, more) => {
      const r = await round({ how: 'error' }, `${call}(${more})`)
      return r.heard.length === 1 && r.heard[0].request ? r.heard[0].request : r
    }
    P.createShapes = {}
    const wanted = (name) => !process.env.CASES || new RegExp(process.env.CASES).test(name)
    for (const [name, more] of Object.entries(CREATE_SHAPES)) if (wanted(name)) P.createShapes[name] = await shape('oaCreate', more)
    P.getShapes = {}
    for (const [name, more] of Object.entries(GET_SHAPES)) if (wanted(name)) P.getShapes[name] = await shape('oaGet', more)
    P.refused = {}
    for (const [name, expression] of Object.entries(REFUSED)) if (wanted(name)) P.refused[name] = await round({ how: 'error' }, expression)
    // What Chrome checks in an answer, in which order, and what it lets through.
    P.createFields = await round({ how: 'fields' }, 'oaCreate({}, 4000)')
    P.getFields = await round({ how: 'fields' }, 'oaGet({}, 4000)')
    const B32 = Buffer.alloc(32, 7).toString('base64url')
    // Authenticator data that is well formed and is not what the attestation object holds.
    const OTHER_DATA = Buffer.concat([Buffer.alloc(32, 1), Buffer.from([5, 0, 0, 0, 1])]).toString('base64url')
    const cborHead = (major, n) => (n < 24 ? [(major << 5) | n] : [(major << 5) | 24, n])
    const cborText = (text) => [...cborHead(3, text.length), ...Buffer.from(text)]
    const attestationOf = (pairs) => Buffer.from([...cborHead(5, pairs.length), ...pairs.flatMap(([key, value]) => [...cborText(key), ...value])]).toString('base64url')
    const DATA_BYTES = [...cborHead(2, 37), ...Buffer.alloc(32, 1), 5, 0, 0, 0, 1]
    // Attestations that do hold a credential: its id, and its key as COSE writes one.
    const cborInt = (n) => (n >= 0 ? cborHead(0, n) : n >= -24 ? [0x20 | (-1 - n)] : -1 - n < 256 ? [0x38, -1 - n] : [0x39, (-1 - n) >> 8, (-1 - n) & 255])
    const cborBytes = (bytes) => [...(bytes.length < 24 ? [0x40 | bytes.length] : bytes.length < 256 ? [0x58, bytes.length] : [0x59, bytes.length >> 8, bytes.length & 255]), ...bytes]
    const cose = (pairs) => [0xa0 | pairs.length, ...pairs.flatMap(([key, value]) => [...cborInt(key), ...(typeof value === 'number' ? cborInt(value) : cborBytes(value))])]
    const KEY_X = Buffer.from('f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU', 'base64url')
    const KEY_Y = Buffer.from('x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0', 'base64url')
    const P256 = cose([[1, 2], [3, -7], [-1, 1], [-2, KEY_X], [-3, KEY_Y]])
    const ED_X = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex')
    const ED_DER = Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), ED_X]).toString('base64url')
    const RSA_N = Buffer.from('ymEUrPrykhIxcrFhdJ-xANzIeKaHIEp1nwi-FYTMq2BDJrxm2yK5eIF1eHe7KlmEiHKfw8zTIYqs9wItn1u-Hur9Z8SylLjCyTLpSJ98rMxKgL_Ii_wMP8qPhLHkRBVfAIYLB5SZElQxvRDLEpib2Qxw6uQN3RCryE6nw7ysbTxWW7SnqCA4ISBskBcsraq_qa0uVO-SYBWZJgQ_JQwHP0l98pUCA-18KjLlMaCLMj7DcwKiEJDur_oC1cxEhrhQzliGd0AYxmFrMQWcmnRoPe2NK6vVKG4VTZBnujhTS49-yg1f8XImzbWQWoU7eaORsR_GB7x6LNfhCtdapLCJzQ', 'base64url')
    const RSA_DER = 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAymEUrPrykhIxcrFhdJ-xANzIeKaHIEp1nwi-FYTMq2BDJrxm2yK5eIF1eHe7KlmEiHKfw8zTIYqs9wItn1u-Hur9Z8SylLjCyTLpSJ98rMxKgL_Ii_wMP8qPhLHkRBVfAIYLB5SZElQxvRDLEpib2Qxw6uQN3RCryE6nw7ysbTxWW7SnqCA4ISBskBcsraq_qa0uVO-SYBWZJgQ_JQwHP0l98pUCA-18KjLlMaCLMj7DcwKiEJDur_oC1cxEhrhQzliGd0AYxmFrMQWcmnRoPe2NK6vVKG4VTZBnujhTS49-yg1f8XImzbWQWoU7eaORsR_GB7x6LNfhCtdapLCJzQIDAQAB'
    const RP_HASH = createHash('sha256').update('localhost').digest()
    const credData = (key, { flags = 0x45, counter = 0, more = [] } = {}) => [...RP_HASH, flags, 0, 0, 0, counter, ...Buffer.alloc(16), 0, 16, ...Array.from({ length: 16 }, (_, i) => i + 1), ...key, ...more]
    const b64 = (bytes) => Buffer.from(bytes).toString('base64url')
    /** An answer's attestation object and the authenticator data to go with it ([path, value] pairs for the patch). */
    const attested = (key, { members, data = credData(key), told = data, encoded } = {}) => [
      ['response.attestationObject', encoded ?? attestationOf(members ? members(cborBytes(data)) : [['fmt', cborText('none')], ['attStmt', [0xa0]], ['authData', cborBytes(data)]])],
      ['response.authenticatorData', b64(told)]
    ]
    const GOOD = [['fmt', cborText('none')], ['attStmt', [0xa0]]]
    const CREATE_PATCHES = {
      otherId: [['id', 'ZGlmZmVyZW50']],
      idNotBase64: [['id', '***']],
      rawIdNotBase64: [['rawId', '***']],
      otherType: [['type', 'other']],
      noType: [['type']],
      oddAttachment: [['authenticatorAttachment', 'weird']],
      noAttachment: [['authenticatorAttachment']],
      platform: [['authenticatorAttachment', 'platform'], ['response.transports', ['internal', 'hybrid']]],
      oddTransport: [['response.transports', ['weird']]],
      noTransports: [['response.transports']],
      noPublicKey: [['response.publicKey']],
      noAlgorithm: [['response.publicKeyAlgorithm']],
      noAuthenticatorData: [['response.authenticatorData']],
      junkAttestation: [['response.attestationObject', 'anVuaw']],
      junkAuthenticatorData: [['response.authenticatorData', 'anVuaw']],
      junkClientData: [['response.clientDataJSON', 'anVuaw']],
      noExtensionResults: [['clientExtensionResults']],
      extensionResults: [['clientExtensionResults', { credProps: { rk: true }, prf: { enabled: true }, largeBlob: { supported: true }, hmacCreateSecret: true, unknownOne: 1 }]],
      extra: [['somethingElse', 1], ['response.somethingElse', 1]],
      noClientData: [['response.clientDataJSON']],
      clientDataNotBase64: [['response.clientDataJSON', '***']],
      oddAttachmentNoResponse: [['authenticatorAttachment', 'weird'], ['response']],
      oddAttachmentNoRawId: [['authenticatorAttachment', 'weird'], ['rawId']],
      algorithmAsText: [['response.publicKeyAlgorithm', '-7']],
      transportsAsText: [['response.transports', 'usb']],
      publicKeyNotBase64: [['response.publicKey', '***']],
      idAsNumber: [['id', 5]],
      resultsCredProps: [['clientExtensionResults', { credProps: { rk: false } }]],
      resultsCredPropsEmpty: [['clientExtensionResults', { credProps: {} }]],
      resultsPrf: [['clientExtensionResults', { prf: { enabled: true, results: { first: B32, second: B32 } } }]],
      resultsPrfShort: [['clientExtensionResults', { prf: { enabled: true, results: { first: 'c2FsdGVk' } } }]],
      resultsLargeBlob: [['clientExtensionResults', { largeBlob: { supported: false } }]],
      resultsKey: [['clientExtensionResults', { hmacCreateSecret: false, credBlob: true, minPinLength: 4, credentialProtectionPolicy: 'userVerificationRequired' }]],
      resultsOddKinds: [['clientExtensionResults', { credProps: true, hmacCreateSecret: 'yes' }]],
      otherAuthenticatorData: [['response.authenticatorData', OTHER_DATA]],
      emptyAuthenticatorData: [['response.authenticatorData', '']],
      junkPublicKey: [['response.publicKey', 'anVuaw']],
      emptyPublicKey: [['response.publicKey', '']],
      otherAlgorithm: [['response.publicKeyAlgorithm', -257]],
      algorithmFraction: [['response.publicKeyAlgorithm', -7.5]],
      attestationNotMap: [['response.attestationObject', 'AQ']],
      attestationEmpty: [['response.attestationObject', '']],
      // The three members in another order, with no credential in the data, one member short, and with one more.
      attestationBare: [['response.attestationObject', attestationOf([['fmt', cborText('none')], ['attStmt', [0xa0]], ['authData', DATA_BYTES]])], ['response.authenticatorData', OTHER_DATA]],
      attestationOutOfOrder: [['response.attestationObject', attestationOf([['authData', DATA_BYTES], ['fmt', cborText('none')], ['attStmt', [0xa0]]])], ['response.authenticatorData', OTHER_DATA]],
      attestationNoStatement: [['response.attestationObject', attestationOf([['fmt', cborText('none')], ['authData', DATA_BYTES]])], ['response.authenticatorData', OTHER_DATA]],
      attestationMore: [['response.attestationObject', attestationOf([['fmt', cborText('none')], ['more', [1]], ['attStmt', [0xa0]], ['authData', DATA_BYTES]])], ['response.authenticatorData', OTHER_DATA]],
      attestationOtherFormat: [['response.attestationObject', attestationOf([['fmt', cborText('conf')], ['attStmt', [0xa1, ...cborText('x'), 1]], ['authData', DATA_BYTES]])], ['response.authenticatorData', OTHER_DATA]],
      attestationShortData: [['response.attestationObject', attestationOf([['fmt', cborText('none')], ['attStmt', [0xa0]], ['authData', [...cborHead(2, 36), ...Buffer.alloc(36, 1)]]])], ['response.authenticatorData', OTHER_DATA]],
      attestationTrailingData: [['response.attestationObject', attestationOf([['fmt', cborText('none')], ['attStmt', [0xa0]], ['authData', [...cborHead(2, 38), ...Buffer.alloc(32, 1), 5, 0, 0, 0, 1, 9]]])], ['response.authenticatorData', OTHER_DATA]],
      attestationThenMore: [['response.attestationObject', Buffer.concat([Buffer.from(attestationOf([['fmt', cborText('none')], ['attStmt', [0xa0]], ['authData', DATA_BYTES]]), 'base64url'), Buffer.from([0])]).toString('base64url')], ['response.authenticatorData', OTHER_DATA]],
      rebuilt: attested(P256),
      rebuiltOutOfOrder: attested(P256, { members: (data) => [['authData', data], ...GOOD] }),
      rebuiltMore: attested(P256, { members: (data) => [['fmt', cborText('none')], ['more', [1]], ['attStmt', [0xa0]], ['authData', data]] }),
      rebuiltOtherFormat: attested(P256, { members: (data) => [['fmt', cborText('conf')], ['attStmt', [0xa1, ...cborText('x'), 1]], ['authData', data]] }),
      rebuiltNoStatement: attested(P256, { members: (data) => [['fmt', cborText('none')], ['authData', data]] }),
      rebuiltThenMore: attested(P256, { encoded: b64([...Buffer.from(attestationOf([...GOOD, ['authData', cborBytes(credData(P256))]]), 'base64url'), 0]) }),
      rebuiltDataThenMore: attested(P256, { data: credData(P256, { more: [9] }) }),
      rebuiltWithExtensions: attested(P256, { data: credData(P256, { flags: 0xc5, more: [0xa1, ...cborText('credProtect'), 2] }) }),
      rebuiltExtensionsNotMap: attested(P256, { data: credData(P256, { flags: 0xc5, more: [2] }) }),
      rebuiltNotMinimal: attested(P256, { encoded: b64([0xa3, ...cborText('fmt'), ...cborText('none'), ...cborText('attStmt'), 0xa0, ...cborText('authData'), 0x59, 0, 148, ...credData(P256)]) }),
      rebuiltOtherCounter: attested(P256, { told: credData(P256, { counter: 7 }) }),
      rebuiltNoUserPresent: attested(P256, { data: credData(P256, { flags: 0x40 }) }),
      keyEd25519: [...attested(cose([[1, 1], [3, -8], [-1, 6], [-2, ED_X]])), ['response.publicKeyAlgorithm', -8], ['response.publicKey', ED_DER]],
      keyEd25519OtherDer: [...attested(cose([[1, 1], [3, -8], [-1, 6], [-2, ED_X]])), ['response.publicKeyAlgorithm', -8]],
      keyEd25519Short: [...attested(cose([[1, 1], [3, -8], [-1, 6], [-2, ED_X.subarray(0, 31)]])), ['response.publicKeyAlgorithm', -8], ['response.publicKey', ED_DER]],
      keyRsa: [...attested(cose([[1, 3], [3, -257], [-1, RSA_N], [-2, Buffer.from([1, 0, 1])]])), ['response.publicKeyAlgorithm', -257], ['response.publicKey', RSA_DER]],
      keyRsaOtherDer: [...attested(cose([[1, 3], [3, -257], [-1, RSA_N], [-2, Buffer.from([1, 0, 1])]])), ['response.publicKeyAlgorithm', -257]],
      keyUnknown: [...attested(cose([[1, 99], [3, -999]])), ['response.publicKeyAlgorithm', -999], ['response.publicKey']],
      keyUnknownWithDer: [...attested(cose([[1, 99], [3, -999]])), ['response.publicKeyAlgorithm', -999]],
      keyUnknownEmptyDer: [...attested(cose([[1, 99], [3, -999]])), ['response.publicKeyAlgorithm', -999], ['response.publicKey', '']],
      keyP256OtherAlgorithm: [...attested(cose([[1, 2], [3, -999], [-1, 1], [-2, KEY_X], [-3, KEY_Y]])), ['response.publicKeyAlgorithm', -999]],
      keyOffCurve: [...attested(cose([[1, 2], [3, -7], [-1, 1], [-2, KEY_X], [-3, Buffer.alloc(32)]])), ['response.publicKey', b64([...Buffer.from('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE', 'base64url'), ...KEY_X, ...Buffer.alloc(32)])]],
      keyOtherCurve: [...attested(cose([[1, 2], [3, -7], [-1, 2], [-2, KEY_X], [-3, KEY_Y]]))],
      keyNoAlgorithm: [...attested(cose([[1, 2], [-1, 1], [-2, KEY_X], [-3, KEY_Y]]))],
      keyNotMap: attested([1]),
      otherRawId: [['rawId', 'ZGlmZmVyZW50']],
      transportsCable: [['response.transports', ['cable']]],
      base64Padded: [['rawId', 'AQIDBAUGBwgJCgsMDQ4PEA=='], ['response.publicKey', 'anVuaw==']],
      base64Standard: [['rawId', '+/+/'], ['id', '-_-_']],
      emptyRawId: [['rawId', '']],
      emptyId: [['id', '']],
      transportsMixed: [['response.transports', ['usb', 5]]],
      transportsMany: [['response.transports', ['usb', 'usb', 'cable', 'hybrid', 'nfc', 'ble', 'internal', 'smart-card', 'aoa']]],
      transportsNone: [['response.transports', []]],
      responseNotDict: [['response', 'x']],
      resultsNotDict: [['clientExtensionResults', 'x']],
      resultsPrfNoEnabled: [['clientExtensionResults', { prf: {} }]],
      resultsPrfDisabled: [['clientExtensionResults', { prf: { enabled: false } }]],
      resultsPrfOdd: [['clientExtensionResults', { prf: true }]],
      resultsPrfResultsOnly: [['clientExtensionResults', { prf: { results: { first: B32 } } }]],
      resultsPrfNoFirst: [['clientExtensionResults', { prf: { enabled: true, results: {} } }]],
      resultsPrfSecondShort: [['clientExtensionResults', { prf: { enabled: true, results: { first: B32, second: 'c2FsdGVk' } } }]],
      resultsPrfSecondOnly: [['clientExtensionResults', { prf: { enabled: true, results: { second: B32 } } }]],
      resultsLargeBlobEmpty: [['clientExtensionResults', { largeBlob: {} }]],
      resultsLargeBlobOdd: [['clientExtensionResults', { largeBlob: true }]],
      resultsLargeBlobText: [['clientExtensionResults', { largeBlob: { supported: 'yes' } }]],
      resultsCredPropsText: [['clientExtensionResults', { credProps: { rk: 'yes' } }]],
      resultsCredPropsMore: [['clientExtensionResults', { credProps: { rk: true, authenticatorDisplayName: 'Conf key' } }]],
      resultsAll: [['clientExtensionResults', { appid: true, credBlob: false, credProps: { rk: true }, hmacCreateSecret: true, largeBlob: { supported: true }, minPinLength: 4, prf: { enabled: true }, payment: { isPayment: true }, supplementalPubKeys: { signatures: [] } }]]
    }
    const GET_PATCHES = {
      otherId: [['id', 'ZGlmZmVyZW50']],
      otherType: [['type', 'other']],
      noAttachment: [['authenticatorAttachment']],
      noUserHandle: [['response.userHandle']],
      emptyUserHandle: [['response.userHandle', '']],
      noSignature: [['response.signature']],
      junkAuthenticatorData: [['response.authenticatorData', 'anVuaw']],
      noExtensionResults: [['clientExtensionResults']],
      extensionResults: [['clientExtensionResults', { appid: true, prf: { results: { first: 'c2FsdGVk' } }, largeBlob: { blob: 'YmxvYg' }, getCredBlob: 'YmxvYg', unknownOne: 1 }]],
      noClientData: [['response.clientDataJSON']],
      userHandleNotBase64: [['response.userHandle', '***']],
      signatureNotBase64: [['response.signature', '***']],
      resultsPrf: [['clientExtensionResults', { prf: { results: { first: B32 } } }]],
      resultsPrfBoth: [['clientExtensionResults', { prf: { results: { first: B32, second: B32 } } }]],
      resultsPrfEmpty: [['clientExtensionResults', { prf: {} }]],
      resultsPrfShort: [['clientExtensionResults', { prf: { results: { first: 'c2FsdGVk' } } }]],
      resultsLargeBlob: [['clientExtensionResults', { largeBlob: { blob: 'YmxvYg' } }]],
      resultsLargeBlobWritten: [['clientExtensionResults', { largeBlob: { written: true } }]],
      resultsAppid: [['clientExtensionResults', { appid: true }]],
      resultsCredBlob: [['clientExtensionResults', { getCredBlob: 'YmxvYg' }]],
      resultsUnknown: [['clientExtensionResults', { unknownOne: 1 }]],
      oddAttachment: [['authenticatorAttachment', 'weird']],
      platform: [['authenticatorAttachment', 'platform']],
      idAsNumber: [['id', 5]],
      rawIdNotBase64: [['rawId', '***']],
      emptySignature: [['response.signature', '']],
      emptyAuthenticatorData: [['response.authenticatorData', '']],
      authenticatorDataNotBase64: [['response.authenticatorData', '***']],
      clientDataNotBase64: [['response.clientDataJSON', '***']],
      userHandleAsNumber: [['response.userHandle', 5]],
      responseNotDict: [['response', 'x']],
      extra: [['somethingElse', 1], ['response.attestationObject', 'anVuaw'], ['response.transports', ['usb']]],
      resultsPrfOdd: [['clientExtensionResults', { prf: true }]],
      resultsPrfEnabled: [['clientExtensionResults', { prf: { enabled: true } }]],
      resultsPrfNoFirst: [['clientExtensionResults', { prf: { results: {} } }]],
      resultsLargeBlobOdd: [['clientExtensionResults', { largeBlob: { blob: '***' } }]],
      resultsLargeBlobEmpty: [['clientExtensionResults', { largeBlob: {} }]],
      resultsLargeBlobBoth: [['clientExtensionResults', { largeBlob: { blob: 'YmxvYg', written: false } }]],
      resultsLargeBlobText: [['clientExtensionResults', { largeBlob: { written: 'yes' } }]],
      resultsCredBlobOdd: [['clientExtensionResults', { getCredBlob: '***' }]],
      resultsCredBlobBool: [['clientExtensionResults', { getCredBlob: true }]],
      resultsCredBlobEmpty: [['clientExtensionResults', { getCredBlob: '' }]],
      resultsAppidText: [['clientExtensionResults', { appid: 'yes' }]],
      resultsAppidFalse: [['clientExtensionResults', { appid: false }]],
      resultsOfCreate: [['clientExtensionResults', { credProps: { rk: true }, hmacCreateSecret: true, credBlob: true, hmacGetSecret: { output1: B32 } }]]
    }
    const patched = async (call, patch) => {
      const r = await round({ how: 'patch', patch }, `${call}({}, 1500)`)
      return { page: r.page, completed: r.heard[0]?.completed ?? r.heard }
    }
    P.createPatched = {}
    for (const [name, patch] of Object.entries(CREATE_PATCHES)) if (wanted(name)) P.createPatched[name] = await patched('oaCreate', patch)
    P.getPatched = {}
    for (const [name, patch] of Object.entries(GET_PATCHES)) if (wanted(name)) P.getPatched[name] = await patched('oaGet', patch)
    P.get_neither = await round({ how: 'neither' }, 'oaGet({}, 1500)')
    P.capabilitiesNo = await round({ how: 'ok', isUvpaa: false }, 'oaPlain(() => PublicKeyCredential.getClientCapabilities ? PublicKeyCredential.getClientCapabilities() : Promise.resolve("no getClientCapabilities"))')
    P.createOtherSite = await round({ how: 'ok' }, `oaCreate({ rp: { id: 'example.com', name: 'x' } })`)
    P.createAborted = await round({ how: 'hold' }, 'oaCreate({}, 700)')
    P.createAnsweredLate = await ext('oaAnswerHeld()')
    P.get = await round({ how: 'ok' }, 'oaGet()')
    P.getRich = await round({ how: 'ok' }, `oaGet(${RICH_GET})`)
    P.getError = await round({ how: 'error' }, 'oaGet()')
    P.getConditional = await round({ how: 'ok' }, `oaGet({}, 2500, 'conditional')`)
    P.getAborted = await round({ how: 'hold' }, 'oaGet({}, 700)')
    P.uvpaaYes = await round({ how: 'ok', isUvpaa: true }, 'oaPlain(() => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())')
    P.uvpaaNo = await round({ how: 'ok', isUvpaa: false }, 'oaPlain(() => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())')
    P.conditional = await round({ how: 'ok' }, 'oaPlain(() => PublicKeyCredential.isConditionalMediationAvailable())')
    P.capabilities = await round({ how: 'ok', isUvpaa: true }, 'oaPlain(() => PublicKeyCredential.getClientCapabilities ? PublicKeyCredential.getClientCapabilities() : Promise.resolve("no getClientCapabilities"))')
    P.stray = await ext('oaCompleteStray()')
    P.completeOdd = await ext('oaCompleteOdd()')
    // The extension lets go of the proxy while a page's request waits for it.
    const leftWaiting = async (expression) => {
      await ext(`oaPlan({ how: 'hold' })`)
      await evaluate(web, IN_PAGE)
      await evaluate(web, `void (window.oaWaiting = ${expression})`)
      await sleep(600)
      const detached = await ext('oaDetach()')
      const pageGot = await Promise.race([evaluate(web, 'oaWaiting', 8000), sleep(4000).then(() => 'still waiting')])
      const out = { detached, page: pageGot, heard: await ext('oaHeard()'), answeredLate: await ext('oaAnswerHeldAny()'), attachedAgain: await attachProxy() }
      await ext(`oaGo(${tab})`)
      return out
    }
    P.detachWhileCreating = await leftWaiting('oaCreate()')
    P.detachWhileGetting = await leftWaiting('oaGet()')
    P.detachWhileAsking = await leftWaiting('oaPlain(() => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())')
    // Two requests at once from one page, and a request from a frame of another site.
    P.twoAtOnce = await round({ how: 'ok' }, `Promise.all([oaCreate(), oaGet()]).then(([a, b]) => ({ create: a.ok ? 'ok' : a, get: b.ok ? 'ok' : b }))`)
    P.twoCreates = await round({ how: 'ok' }, `Promise.all([oaCreate(), oaCreate()]).then((all) => all.map((a) => (a.ok ? 'ok' : a)))`)
    // Chrome for Testing watches the user's application-support directory even with --user-data-dir.
    if (chromeMode) {
      P.remoteSession = { skipped: 'Requires writing outside the disposable Chrome profile' }
      console.warn('SKIP proxy.remoteSession', P.remoteSession.skipped)
    } else {
      await ext(`oaPlan({ how: 'ok' })`)
      await sleep(300)
      P.remoteSession = await remoteSessionSignals(profile, ID, async () => {
        await sleep(1200)
        return ext('oaHeard()')
      })
    }
    // The page leaves while its request waits.
    await ext(`oaPlan({ how: 'hold' })`)
    await evaluate(web, IN_PAGE)
    await evaluate(web, 'void oaCreate()')
    await sleep(600)
    await ext(`oaGo(${tab}, '${SITE}/plain?left')`)
    P.pageLeft = { heard: await ext('oaHeard()'), answeredLate: await ext('oaAnswerHeld()') }
    await ext(`oaGo(${tab}, '${SITE}/plain?webauthn')`)

    // A second extension asks for the proxy while the first has it, and the other way round.
    if (second) {
      P.second = { whileTaken: await evaluate(second, 'oaAttach()'), detachNotHeld: await evaluate(second, 'oaDetach()') }
      P.detach = await ext('oaDetach()')
      P.second.whenFree = await evaluate(second, 'oaAttach()')
      P.second.firstWhileTaken = await ext('oaAttach()')
      P.second.detach = await evaluate(second, 'oaDetach()')
    } else {
      P.detach = await ext('oaDetach()')
    }
    P.detachAgain = await ext('oaDetach()')
    // Three minutes and more of waiting, so only when asked for (ONLY=proxy,timeout): what becomes of a request nobody answers.
    if (only?.includes('timeout')) {
      await attachProxy()
      const outlasted = async (expression) => {
        await ext(`oaPlan({ how: 'hold' })`)
        await evaluate(web, IN_PAGE)
        await evaluate(web, `void (window.oaWaiting = ${expression})`)
        const at = {}
        for (const seconds of [150, 200, 320]) {
          await sleep(seconds * 1000 - (at.last ?? 0) * 1000)
          at.last = seconds
          at[seconds] = { page: await Promise.race([evaluate(web, 'oaWaiting', 8000), sleep(1500).then(() => 'still waiting')]), heard: await ext('oaHeard()') }
          if (at[seconds].page !== 'still waiting') break
        }
        delete at.last
        const out = { at, answeredLate: await ext('oaAnswerHeldAny()') }
        await ext(`oaGo(${tab})`)
        return out
      }
      report.slow = { createTimeoutTiny: await outlasted('oaCreate({ timeout: 1 })'), getTimeout4min: await outlasted('oaGet({ timeout: 240000 })') }
      await ext('oaDetach()')
    }
    if (!chromeMode) report.own.uvpaaAfter = await inPage('oaPlain(() => PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())')
    P.heardAfterDetach = await ext('oaHeard()')
    await ext(`chrome.tabs.remove(${tab})`)
    await ext(`oaActivate(${pageTab})`)
    save()
  }

  if (part('downloads')) {
    const D = (report.downloads = {})
    const CASES = {
      'get-plain': {},
      'get-headers': { headers: [{ name: 'X-Conf', value: '1' }, { name: 'Accept', value: 'text/x-conf' }] },
      'get-page': { as: 'html' },
      'get-body': { body: 'a body with GET' },
      'get-explicit': { method: 'GET' },
      'post-form': { method: 'POST', body: 'a=1&b=2', headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }] },
      'post-json': { method: 'POST', body: '{"a":1}', headers: [{ name: 'Content-Type', value: 'application/json' }, { name: 'X-Conf', value: '2' }] },
      'post-bare': { method: 'POST', body: 'a bare body' },
      'post-empty': { method: 'POST' },
      'post-empty-body': { method: 'POST', body: '' },
      'post-unicode': { method: 'POST', body: 'h\u00e9llo \u2713' },
      'post-page': { method: 'POST', body: 'x', as: 'html' },
      'post-inline': { method: 'POST', body: 'x', as: 'inline' },
      'post-redirect': { method: 'POST', body: 'moved', path: '/echo-redirect' },
      'post-redirect-keep': { method: 'POST', body: 'kept', path: '/echo-keep' },
      'header-binary': { headers: [{ name: 'X-Bin', binaryValue: [104, 105] }] },
      'header-both': { headers: [{ name: 'X-Conf', value: 'a', binaryValue: [98] }] },
      'header-neither': { headers: [{ name: 'X-Conf' }] },
      'header-referer': { headers: [{ name: 'Referer', value: 'http://example.com/' }] },
      'header-cookie': { headers: [{ name: 'Cookie', value: 'a=b' }] },
      'header-host': { headers: [{ name: 'Host', value: 'example.com' }] },
      'header-origin': { headers: [{ name: 'Origin', value: 'http://example.com' }] },
      'header-agent': { headers: [{ name: 'User-Agent', value: 'conf-agent' }] },
      'header-sec': { headers: [{ name: 'Sec-Fetch-Mode', value: 'cors' }] },
      'header-proxy': { headers: [{ name: 'Proxy-Authorization', value: 'x' }] },
      'header-length': { method: 'POST', body: 'abc', headers: [{ name: 'Content-Length', value: '1' }] },
      'header-bad-name': { headers: [{ name: 'X Conf', value: '1' }] },
      'method-put': { method: 'PUT' },
      'method-lower': { method: 'post', body: 'x' }
    }
    for (const [k, options] of Object.entries(CASES)) {
      D[k] = await ext(`oaDownload(${JSON.stringify(k)}, ${JSON.stringify(options)})`, 20000).catch((err) => ({ threw: err.message.split('\n')[0] }))
      save()
    }
  }

  await ext(`chrome.tabs.remove(${pageTab})`).catch(() => undefined)
} catch (err) {
  report.failed = String(err?.stack ?? err)
  console.error(report.failed)
}
writeFileSync(out, JSON.stringify(report, null, 1))
console.log(`written ${out}`)
process.exit(report.failed ? 1 : 0)
