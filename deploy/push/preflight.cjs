// Run only on the relay host (--health) or against an explicitly approved staging deployment.
const crypto = require('node:crypto')
const { once, on } = require('node:events')
const { readFileSync } = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const { WebSocket } = require('ws')
const { publicHost, pushConfig } = require('../../build/push-config.cjs')

const version = '1.86.0'
const network = { http: http.request, https: https.request, socket: (url, options) => new WebSocket(url, options) }
const timeout = ms => AbortSignal.timeout(ms)

function stagingConfig(host, input) {
  if (!publicHost(host)) throw Error('Expected the approved public staging hostname.')
  const config = pushConfig({ OPENARC_PUSH_URL: 'wss://' + host + '/', OPENARC_PUSH_ORIGIN: 'https://' + host })
  if (input !== 'OPENARC_PUSH_URL=' + config.relay + '\nOPENARC_PUSH_ORIGIN=' + config.origin + '\n') throw Error('Use the exact browser.env rendered for the approved staging host.')
  return config
}

// Neither redirects nor cookies are accepted. A response body can contain operator details.
async function exchange(request, url, headers, body) {
  const req = request(url, {
    method: headers ? 'POST' : 'GET', headers, agent: false, rejectUnauthorized: true, signal: timeout(10000)
  })
  const received = once(req, 'response')
  // After headers arrive, the body iterator handles an aborted response.
  req.on('error', () => {})
  req.end(body)
  const [res] = await received
  const chunks = []
  let length = 0
  for await (const chunk of res) {
    length += chunk.length
    if (length > 16384) throw Error()
    chunks.push(chunk)
  }
  if (res.complete === false || res.headers['set-cookie']) throw Error()
  return { status: res.statusCode, body: Buffer.concat(chunks) }
}

async function health(io = network) {
  for (const [role, port] of [['Autoconnect', 8080], ['Autoendpoint', 8082]]) {
    try {
      const response = await exchange(io.http, 'http://127.0.0.1:' + port + '/health')
      const data = JSON.parse(response.body.toString())
      if (response.status !== 200 || data?.status !== 'OK' || data.version !== version) throw Error()
      if (role === 'Autoconnect' && (!Number.isSafeInteger(data.connections) || data.connections < 0)) throw Error()
      if (role === 'Autoendpoint' && (data.router_table?.status !== 'OK' || data.message_table?.status !== 'OK')) throw Error()
    } catch {
      throw Error(role + ' health check failed. Verify the local service, version and table status.')
    }
  }
  return 'Both Autopush ' + version + ' services and both Autoendpoint table checks passed.'
}

function sender(origin) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const { x, y } = publicKey.export({ format: 'jwk' })
  const key = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64url')
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  const claims = { aud: origin, sub: origin, exp: Math.floor(Date.now() / 1000) + 300 }
  const token = encode({ typ: 'JWT', alg: 'ES256' }) + '.' + encode(claims)
  const signature = crypto.sign('sha256', Buffer.from(token), { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return { key, authorization: 'vapid t=' + token + '.' + signature.toString('base64url') + ', k=' + key }
}

async function connect(io, relay, identity) {
  const socket = io.socket(relay, {
    rejectUnauthorized: true, followRedirects: false, agent: false, handshakeTimeout: 10000, maxPayload: 16384, perMessageDeflate: false
  })
  let backoff = false
  socket.once('close', code => { backoff = code === 4774 })
  socket.on('error', () => {})
  socket.once('upgrade', response => {
    if (response.headers['set-cookie']) socket.terminate()
  })
  // Capture queued frames even when they follow hello in the same network read.
  const stream = on(socket, 'message', { close: ['close'], signal: timeout(45000), highWaterMark: 8, lowWaterMark: 2 })
  function send(message) {
    if (socket.readyState !== WebSocket.OPEN) throw Error()
    socket.send(JSON.stringify(message))
  }
  async function receive(type, channelID) {
    const { value } = await stream.next()
    if (!value || value[1]) throw Error()
    const message = JSON.parse(value[0].toString())
    if (message?.messageType !== type || message.channelID !== channelID) throw Error()
    return message
  }
  async function close() {
    await stream.return()
    if (socket.readyState === WebSocket.CLOSED) return
    try {
      const closed = once(socket, 'close', { signal: timeout(3000) })
      socket.close(1000)
      await closed
    } finally {
      socket.terminate()
    }
  }
  try {
    await once(socket, 'open', { signal: timeout(11000) })
    send({ messageType: 'hello', use_webpush: true, uaid: identity })
    const hello = await receive('hello')
    const id = hello.uaid
    if (hello.status !== 200 || hello.use_webpush !== true || typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || (identity && id !== identity)) throw Error()
    return { id, send, receive, close, canResume: () => socket.readyState === WebSocket.CLOSED && !backoff }
  } catch {
    await stream.return()
    socket.terminate()
    throw Error()
  }
}

async function staging(host, input, io = network) {
  const { origin, relay } = stagingConfig(host, input)
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0' || process.env.NODE_DEBUG || process.env.NODE_DEBUG_NATIVE || 'ECE_KEYLOG' in process.env) {
    throw Error('Run without network debugging, key logging or disabled certificate verification.')
  }
  const { encrypt, decrypt } = require('http_ece')
  const { key, authorization } = sender(origin)
  const channelID = crypto.randomUUID()
  const receiver = crypto.createECDH('prime256v1')
  const dh = receiver.generateKeys()
  const authSecret = crypto.randomBytes(16)
  let connection, identity, endpoint
  let cleanup = false
  let phase = 'WebSocket handshake'
  let failure

  async function post(payload) {
    const headers = { Authorization: authorization, TTL: '90' }
    let body
    if (payload) {
      const ephemeral = crypto.createECDH('prime256v1')
      ephemeral.generateKeys()
      body = encrypt(payload, { version: 'aes128gcm', privateKey: ephemeral, salt: crypto.randomBytes(16), dh, authSecret })
      headers['Content-Type'] = 'application/octet-stream'
      headers['Content-Encoding'] = 'aes128gcm'
    }
    return (await exchange(io.https, endpoint, headers, body)).status
  }

  async function receipt(expected) {
    const message = await connection.receive('notification', channelID)
    const { data, version } = message
    if (typeof version !== 'string' || !version || version.length > 1024) throw Error()
    if (expected) {
      if (message.headers?.encoding !== 'aes128gcm' || typeof data !== 'string' || !/^[\w-]+={0,2}$/.test(data)) throw Error()
      const clear = decrypt(Buffer.from(data, 'base64url'), { privateKey: receiver, authSecret, version: 'aes128gcm' })
      if (!clear.equals(expected)) throw Error()
    } else if (data !== undefined || message.headers?.encoding) throw Error()
    connection.send({ messageType: 'ack', updates: [{ channelID, version, code: 100 }] })
  }

  async function unregister() {
    connection.send({ messageType: 'unregister', channelID, code: 200 })
    const reply = await connection.receive('unregister', channelID)
    if (reply.status !== 200) throw Error()
    cleanup = false
  }

  try {
    connection = await connect(io, relay)
    identity = connection.id
    phase = 'channel registration'
    connection.send({ messageType: 'register', channelID, key: key + '=' })
    cleanup = true
    const reply = await connection.receive('register', channelID)
    const prefix = origin + '/wpush/v2/'
    endpoint = reply.pushEndpoint
    if (reply.status !== 200 || typeof endpoint !== 'string' || endpoint.length > 4096 || !endpoint.startsWith(prefix) || !/^[\w-]+$/.test(endpoint.slice(prefix.length))) throw Error()

    phase = 'connected delivery'
    const online = crypto.randomBytes(32)
    if (await post(online) !== 201) throw Error()
    await receipt(online)
    phase = 'empty delivery'
    if (await post() !== 201) throw Error()
    await receipt()
    phase = 'offline queue'
    await connection.close()
    if (!connection.canResume()) throw Error()
    const queued = crypto.randomBytes(32)
    if (await post(queued) !== 201) throw Error()
    phase = 'identity resumption'
    connection = await connect(io, relay, identity)
    phase = 'queued delivery'
    await receipt(queued)
    phase = 'channel retirement'
    await unregister()
    const retired = await post()
    if (![404, 410].includes(retired)) throw Error()
    return 'Verified connected, empty and queued deliveries across reconnect. Sent 3 ACKs. Retired endpoint returned HTTP ' + retired + '.'
  } catch {
    failure = phase
  } finally {
    if (cleanup) {
      try {
        if (connection.canResume() && phase !== 'identity resumption') connection = await connect(io, relay, identity)
        await unregister()
      } catch {}
    }
    await connection?.close().catch(() => {})
  }
  const unconfirmed = cleanup || failure === 'channel retirement'
  throw Error('Web Push preflight failed during ' + failure + '.' + (unconfirmed ? ' Staging channel cleanup was unconfirmed.' : ''))
}

async function run(args) {
  if (args.length === 1 && args[0] === '--health') return health()
  if (args.length === 2 && args[0] === '--staging' && !process.stdin.isTTY) return staging(args[1], readFileSync(0, 'utf8'))
  throw Error('Usage: node deploy/push/preflight.cjs --health OR --staging APPROVED_HOST < browser.env')
}

if (require.main === module) run(process.argv.slice(2)).then(console.log, error => {
  console.error(error.code ? 'Could not read staging settings.' : error.message)
  process.exitCode = 1
})

module.exports = { health, staging, stagingConfig }
