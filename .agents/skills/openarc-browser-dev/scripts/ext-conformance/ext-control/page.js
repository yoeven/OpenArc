const BASE = 'http://127.0.0.1:9479'
const attempt = async (make) => { try { return { ok: (await make()) ?? null } } catch (e) { return { error: e.message } } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const loaded = async (tabId) => {
  await sleep(300)
  for (let i = 0; i < 50 && (await chrome.tabs.get(tabId)).status !== 'complete'; i++) await sleep(100)
  await sleep(200)
}
window.oaOpen = async (url, active) => {
  const tab = await chrome.tabs.create({ url, active })
  await loaded(tab.id)
  return tab.id
}
window.oaGo = async (tabId, url) => {
  if (url) await chrome.tabs.update(tabId, { url })
  else await chrome.tabs.reload(tabId)
  await loaded(tabId)
}
window.oaActivate = (tabId) => chrome.tabs.update(tabId, { active: true }).then(() => sleep(300))

// ---------------------------------------------------------------------------
// Settings: every chrome.privacy.* and chrome.accessibilityFeatures.* the browser has
// ---------------------------------------------------------------------------

const settings = () => {
  const out = {}
  const walk = (o, path, depth) => {
    for (const k of Object.keys(o).sort()) {
      const v = o[k]
      if (!v || typeof v !== 'object') continue
      if (typeof v.get === 'function' && typeof v.set === 'function') out[`${path}.${k}`] = v
      else if (depth < 2) walk(v, `${path}.${k}`, depth + 1)
    }
  }
  walk(chrome.privacy, 'privacy', 0)
  walk(chrome.accessibilityFeatures, 'accessibilityFeatures', 0)
  return out
}
const OTHER_VALUES = {
  'privacy.network.webRTCIPHandlingPolicy': ['disable_non_proxied_udp', 'default', 'bogus'],
  'accessibilityFeatures.animationPolicy': ['none', 'once', 'allowed', 'bogus'],
  'privacy.services.autofillSettings': [['payments'], ['all', 'travel'], [], ['bogus'], { blocked: ['all'] }]
}
/** What each setting says at first, when set to each of its values, to a value of the wrong kind, and when given up. */
window.oaSettings = async () => {
  const report = {}
  for (const [name, setting] of Object.entries(settings())) {
    const events = []
    const heard = (e) => events.push(e)
    setting.onChange?.addListener(heard)
    const step = async (act) => {
      events.length = 0
      const result = await attempt(act)
      await sleep(120)
      return { result, got: await attempt(() => setting.get({})), events: events.slice() }
    }
    const first = await attempt(() => setting.get({}))
    const entry = (report[name] = { first, incognito: await attempt(() => setting.get({ incognito: true })) })
    const initial = first.ok?.value
    const values = OTHER_VALUES[name] ?? (typeof initial === 'boolean' ? [!initial, initial] : [])
    entry.set = {}
    for (const value of values) entry.set[typeof value === 'object' ? JSON.stringify(value) : String(value)] = await step(() => setting.set({ value }))
    entry.wrongKind = await step(() => setting.set({ value: typeof initial === 'boolean' ? 'yes' : 7 }))
    entry.noValue = await attempt(() => setting.set({}))
    entry.incognitoScope = await attempt(() => setting.set({ value: initial, scope: 'incognito_session_only' }))
    entry.clear = await step(() => setting.clear({}))
    setting.onChange?.removeListener(heard)
  }
  return report
}
window.oaSet = (name, value) => attempt(() => settings()[name].set({ value }))
window.oaClear = (name) => attempt(() => settings()[name].clear({}))

// ---------------------------------------------------------------------------
// chrome.webAuthenticationProxy: this page answers the WebAuthn requests of web pages
// ---------------------------------------------------------------------------

const utf8 = (s) => new TextEncoder().encode(s)
const b64u = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))
const cat = (...parts) => Uint8Array.from(parts.flatMap((p) => [...p]))
const head = (major, n) => (n < 24 ? [(major << 5) | n] : n < 256 ? [(major << 5) | 24, n] : [(major << 5) | 25, n >> 8, n & 255])
const cbor = (v) => {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v)
  if (typeof v === 'string') return [...head(3, utf8(v).length), ...utf8(v)]
  if (v instanceof Uint8Array) return [...head(2, v.length), ...v]
  return [...head(5, v.size), ...[...v].flatMap(([k, x]) => [...cbor(k), ...cbor(x)])]
}
// The P-256 key of RFC 7515 A.3: the same answer every run.
const X = unb64u('f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU')
const Y = unb64u('x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0')
const SPKI = cat(unb64u('MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE'), X, Y)
const CRED = Uint8Array.from({ length: 16 }, (_, i) => i + 1)
const clientData = (type, challenge, origin) => utf8(JSON.stringify({ type, challenge, origin, crossOrigin: false }))
const rpHash = async (rpId) => new Uint8Array(await crypto.subtle.digest('SHA-256', utf8(rpId)))

const created = async (request, origin) => {
  const cose = new Uint8Array(cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, X], [-3, Y]])))
  const authData = cat(await rpHash(request.rp.id), [0x45], [0, 0, 0, 0], new Uint8Array(16), [0, CRED.length], CRED, cose)
  const attestationObject = new Uint8Array(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])))
  return {
    id: b64u(CRED), rawId: b64u(CRED), type: 'public-key', authenticatorAttachment: 'cross-platform',
    response: { clientDataJSON: b64u(clientData('webauthn.create', request.challenge, origin)), attestationObject: b64u(attestationObject), authenticatorData: b64u(authData), transports: ['usb'], publicKey: b64u(SPKI), publicKeyAlgorithm: -7 },
    clientExtensionResults: {}
  }
}
const asserted = async (request, origin) => {
  const authData = cat(await rpHash(request.rpId), [0x05], [0, 0, 0, 1])
  return {
    id: b64u(CRED), rawId: b64u(CRED), type: 'public-key', authenticatorAttachment: 'cross-platform',
    response: { clientDataJSON: b64u(clientData('webauthn.get', request.challenge, origin)), authenticatorData: b64u(authData), signature: b64u(Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2])), userHandle: b64u(utf8('user-1')) },
    clientExtensionResults: {}
  }
}

const proxy = chrome.webAuthenticationProxy
/** Everything the proxy heard since it was last asked. */
let heard = []
/** How the next request is answered: ok, error, bad (an answer that is not a credential), junk (not JSON), unknown (another request's id), twice, hold. */
let plan = { how: 'ok', origin: 'http://localhost:9479' }
let held = null
const answer = async (kind, info) => {
  const request = JSON.parse(info.requestDetailsJson)
  const entry = { kind, idIs: typeof info.requestId, keys: Object.keys(info).sort(), request, order: Object.keys(request) }
  heard.push(entry)
  const complete = kind === 'create' ? (d) => proxy.completeCreateRequest(d) : (d) => proxy.completeGetRequest(d)
  const good = async () => JSON.stringify(await (kind === 'create' ? created : asserted)(request, plan.origin))
  const { how } = plan
  if (how === 'hold') return void (held = { info, complete, good })
  if (how === 'ok') entry.completed = await attempt(async () => complete({ requestId: info.requestId, responseJson: await good() }))
  else if (how === 'error') entry.completed = await attempt(() => complete({ requestId: info.requestId, error: { name: plan.name ?? 'NotAllowedError', message: plan.message ?? 'said no' } }))
  else if (how === 'bad') entry.completed = await attempt(() => complete({ requestId: info.requestId, responseJson: JSON.stringify({ id: 'x', type: 'public-key' }) }))
  else if (how === 'junk') {
    entry.completed = await attempt(() => complete({ requestId: info.requestId, responseJson: 'not json' }))
    // What follows the colon is the JSON parser's own wording.
    if (entry.completed.error) entry.completed.error = entry.completed.error.replace(/^(Parsing responseJson failed:).*/, '$1')
  }
  else if (how === 'neither') entry.completed = await attempt(() => complete({ requestId: info.requestId }))
  else if (how === 'both') entry.completed = await attempt(async () => complete({ requestId: info.requestId, responseJson: await good(), error: { name: 'NotAllowedError', message: 'both' } }))
  else if (how === 'patch') {
    // A good answer with some fields changed ([path, value]; no value takes the field out).
    const response = JSON.parse(await good())
    for (const [path, value] of plan.patch) {
      const keys = path.split('.')
      let at = response
      for (const key of keys.slice(0, -1)) at = at[key]
      if (value === undefined || value === null) delete at[keys[keys.length - 1]]
      else at[keys[keys.length - 1]] = value
    }
    entry.completed = await attempt(() => complete({ requestId: info.requestId, responseJson: JSON.stringify(response) }))
  } else if (how === 'fields') {
    // Starts from nothing and adds the field Chrome asks for next, until the answer is taken: the order it checks them in.
    const whole = JSON.parse(await good())
    const response = {}
    entry.asked = []
    for (let i = 0; i < 20; i++) {
      const r = await attempt(() => complete({ requestId: info.requestId, responseJson: JSON.stringify(response) }))
      if (!r.error) break
      entry.asked.push(r.error)
      const field = /: ([\w.]+)$/.exec(r.error)?.[1]
      if (!field) break
      const keys = field.split('.')
      const from = (o) => keys.reduce((at, key) => at?.[key], o)
      // Chrome names a field of `response` without saying it is in there.
      const inResponse = from(whole) === undefined && whole.response[field] !== undefined
      const value = inResponse ? whole.response[field] : from(whole)
      if (value === undefined) break
      if (inResponse) response.response[field] = value
      else if (keys.length === 1) response[field] = field === 'response' ? {} : value
      else keys.slice(0, -1).reduce((at, key) => (at[key] ??= {}), response)[keys[keys.length - 1]] = value
    }
  } else if (how === 'unknown') {
    entry.completedUnknown = await attempt(async () => complete({ requestId: info.requestId + 1000, responseJson: await good() }))
    entry.completed = await attempt(async () => complete({ requestId: info.requestId, responseJson: await good() }))
  } else if (how === 'twice') {
    entry.completed = await attempt(async () => complete({ requestId: info.requestId, responseJson: await good() }))
    entry.completedAgain = await attempt(async () => complete({ requestId: info.requestId, responseJson: await good() }))
  }
}
proxy.onCreateRequest.addListener((info) => void answer('create', info))
proxy.onGetRequest.addListener((info) => void answer('get', info))
proxy.onIsUvpaaRequest.addListener(async (info) => {
  const entry = { kind: 'isUvpaa', idIs: typeof info.requestId, keys: Object.keys(info).sort() }
  heard.push(entry)
  if (plan.how === 'hold') return void (held = { info })
  entry.completed = await attempt(() => proxy.completeIsUvpaaRequest({ requestId: info.requestId, isUvpaa: plan.isUvpaa !== false }))
})
proxy.onRequestCanceled.addListener((requestId) => heard.push({ kind: 'canceled', idIs: typeof requestId, sameRequest: held ? held.info.requestId === requestId : null }))
proxy.onRemoteSessionStateChange.addListener((...args) => heard.push({ kind: 'remoteSessionStateChange', args }))

window.oaPlan = (next) => { plan = { origin: plan.origin, ...next }; held = null; heard = []; return true }
window.oaHeard = async () => { await sleep(200); const out = heard; heard = []; return out }
window.oaAttach = () => attempt(() => proxy.attach())
window.oaDetach = () => attempt(() => proxy.detach())
/** Answers the request that was held back, after the page gave it up. */
window.oaAnswerHeld = () => attempt(async () => held.complete({ requestId: held.info.requestId, responseJson: await held.good() }))
/** Answers whatever was held back: a credential request, or the question whether the platform has an authenticator. */
window.oaAnswerHeldAny = () => attempt(async () => (held.complete ? held.complete({ requestId: held.info.requestId, responseJson: await held.good() }) : proxy.completeIsUvpaaRequest({ requestId: held.info.requestId, isUvpaa: true })))
/** Answers that are not ones, to requests there are none of. */
window.oaCompleteOdd = async () => ({
  createNoId: await attempt(() => proxy.completeCreateRequest({ responseJson: '{}' })),
  createIdText: await attempt(() => proxy.completeCreateRequest({ requestId: 'x', responseJson: '{}' })),
  createNothing: await attempt(() => proxy.completeCreateRequest()),
  createMore: await attempt(() => proxy.completeCreateRequest({ requestId: 987654, responseJson: '{}', more: 1 })),
  createErrorBare: await attempt(() => proxy.completeCreateRequest({ requestId: 987654, error: {} })),
  createErrorText: await attempt(() => proxy.completeCreateRequest({ requestId: 987654, error: 'no' })),
  createErrorMore: await attempt(() => proxy.completeCreateRequest({ requestId: 987654, error: { name: 'NotAllowedError', message: 'x', more: 1 } })),
  createJsonNumber: await attempt(() => proxy.completeCreateRequest({ requestId: 987654, responseJson: 5 })),
  getNoId: await attempt(() => proxy.completeGetRequest({ responseJson: '{}' })),
  isUvpaaNoAnswer: await attempt(() => proxy.completeIsUvpaaRequest({ requestId: 987654 })),
  isUvpaaText: await attempt(() => proxy.completeIsUvpaaRequest({ requestId: 987654, isUvpaa: 'yes' })),
  isUvpaaNoId: await attempt(() => proxy.completeIsUvpaaRequest({ isUvpaa: true })),
  attachMore: await attempt(() => proxy.attach(1)),
  attached: await attempt(() => proxy.attach())
})
window.oaCompleteStray = async () => ({
  create: await attempt(() => proxy.completeCreateRequest({ requestId: 987654, responseJson: '{}' })),
  get: await attempt(() => proxy.completeGetRequest({ requestId: 987654, responseJson: '{}' })),
  isUvpaa: await attempt(() => proxy.completeIsUvpaaRequest({ requestId: 987654, isUvpaa: true }))
})

// ---------------------------------------------------------------------------
// chrome.downloads.download: what the server is sent
// ---------------------------------------------------------------------------

const TOLD = ['accept', 'content-type', 'content-length', 'origin', 'referer', 'cache-control', 'pragma', 'upgrade-insecure-requests', 'x-conf', 'x-bin', 'cookie']
window.oaDownload = async (k, options = {}) => {
  const { as, path = '/echo', ...rest } = options
  const url = `${BASE}${path}?k=${k}${as ? `&as=${as}` : ''}`
  const started = await attempt(() => chrome.downloads.download({ url, conflictAction: 'overwrite', ...rest }))
  if (started.error) return { started }
  const id = started.ok
  let item
  for (let i = 0; i < 60; i++) {
    ;[item] = await chrome.downloads.search({ id })
    if (item && item.state !== 'in_progress') break
    await sleep(100)
  }
  const seen = await (await fetch(`${BASE}/seen?k=${k}`)).json()
  await chrome.downloads.removeFile(id).catch(() => undefined)
  await chrome.downloads.erase({ id })
  const headers = {}
  for (const name of Object.keys(seen?.headers ?? {}).sort()) if (TOLD.includes(name) || name.startsWith('sec-fetch-')) headers[name] = seen.headers[name]
  return {
    started: { ok: typeof id },
    item: item && { state: item.state, error: item.error ?? null, mime: item.mime, url: item.url, finalUrl: item.finalUrl, name: item.filename.slice(item.filename.lastIndexOf('/') + 1), fileSize: item.fileSize },
    seen: seen && { method: seen.method, body: seen.body, headers, agentIsOurs: seen.headers['user-agent'] === 'conf-agent' }
  }
}
