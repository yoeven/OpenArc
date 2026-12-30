// Private TLS relay on loopback. No external name resolution, live secrets or installed certificates.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const crypto = require('node:crypto')
const { once } = require('node:events')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const https = require('node:https')
const { tmpdir } = require('node:os')
const { isAbsolute, join } = require('node:path')
const { WebSocket, WebSocketServer } = require('ws')
const { staging } = require('../../../../deploy/push/preflight.cjs')

const host = 'push.relay-staging.org'
const origin = 'https://' + host
const relay = 'wss://' + host + '/'
const config = 'OPENARC_PUSH_URL=' + relay + '\nOPENARC_PUSH_ORIGIN=' + origin + '\n'
const address = '127.0.0.1'
const openssl = process.argv[2]
if (process.argv.length !== 3 || !isAbsolute(openssl)) throw Error('Pass the absolute path to a trusted OpenSSL 3 binary')

function valid(header, key) {
  const match = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header)
  if (!match || match[4] + '=' !== key) return false
  const point = Buffer.from(key, 'base64url')
  const jwk = { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }
  const claims = JSON.parse(Buffer.from(match[2], 'base64url').toString())
  const now = Date.now() / 1000
  return point.length === 65 && point[0] === 4 && JSON.parse(Buffer.from(match[1], 'base64url').toString()).alg === 'ES256' &&
    claims.aud === origin && claims.exp > now && claims.exp <= now + 300 && crypto.verify('sha256', Buffer.from(match[1] + '.' + match[2]), {
      key: crypto.createPublicKey({ key: jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363'
    }, Buffer.from(match[3], 'base64url'))
}

async function check(cert, key, mode) {
  const uaid = crypto.randomUUID().replaceAll('-', '')
  const path = '/wpush/v2/disposable_stage-token'
  const sent = []
  const acked = []
  const calls = []
  let open, channelID, signingKey, queued, removed
  const server = https.createServer({ cert, key }, async (req, res) => {
    assert.equal(req.socket.remoteAddress, address)
    assert.equal(req.headers.host, host)
    assert.equal(req.url, path)
    assert.equal(req.method, 'POST')
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.ttl, '90')
    assert(valid(req.headers.authorization, signingKey))
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const data = Buffer.concat(chunks)
    if (removed) {
      calls.push('retired')
      return res.writeHead(mode === 'still-active' ? 201 : 410).end()
    }
    if (mode === 'redirect') return res.writeHead(302, { Location: 'https://unapproved.invalid/secret' }).end('do-not-log')
    if (mode === 'cookie') return res.writeHead(201, { 'Set-Cookie': 'do-not-log=1' }).end()
    if (mode === 'oversize') return res.writeHead(201).end('x'.repeat(16385))
    if (mode === 'dropped' || mode === 'backoff') {
      open.close(mode === 'backoff' ? 4774 : 1000)
      return res.writeHead(201).end()
    }
    const version = crypto.randomUUID()
    const message = { messageType: 'notification', version, channelID }
    if (data.length) {
      assert.equal(req.headers['content-encoding'], 'aes128gcm')
      assert.equal(req.headers['content-type'], 'application/octet-stream')
      message.headers = { encoding: 'aes128gcm' }
      message.data = mode === 'bad-envelope' ? 'do-not-log' : data.toString('base64url')
    }
    sent.push(version)
    if (open?.readyState === WebSocket.OPEN) {
      calls.push(data.length ? 'connected' : 'empty')
      open.send(JSON.stringify(message))
    } else {
      calls.push('queued')
      queued = message
    }
    res.writeHead(201).end()
  })
  const peers = new WebSocketServer({ server, path: '/', maxPayload: 16384 })
  if (mode === 'ws-cookie') peers.on('headers', headers => headers.push('Set-Cookie: do-not-log=1'))
  peers.on('connection', (ws, req) => {
    assert.equal(req.headers.host, host)
    assert.equal(req.headers.cookie, undefined)
    assert.equal(req.headers.authorization, undefined)
    ws.on('error', () => ws.terminate())
    ws.on('message', bytes => {
      const msg = JSON.parse(bytes.toString())
      const { messageType } = msg
      const send = data => ws.send(JSON.stringify(data))
      if (messageType === 'hello') {
        assert.equal(msg.use_webpush, true)
        assert.equal(msg.uaid, channelID ? uaid : undefined)
        calls.push(channelID ? 'resume' : 'hello')
        open = ws
        const identity = channelID && mode === 'new-identity' ? '0'.repeat(32) : uaid
        send({ messageType, status: 200, use_webpush: true, uaid: identity })
        if (queued && identity === uaid) send(queued)
      } else if (messageType === 'register') {
        assert.equal(channelID, undefined)
        assert.match(msg.channelID, /^[\da-f-]{36}$/)
        assert.match(msg.key, /^[\w-]{87}=$/)
        signingKey = msg.key
        channelID = msg.channelID
        calls.push('register')
        const pushEndpoint = mode === 'wrong-host' ? 'https://unapproved.invalid' + path : origin + path + (mode === 'wrong-path' ? '?do-not-log' : '')
        send({ messageType, status: 200, channelID, pushEndpoint })
      } else if (messageType === 'ack') {
        assert.deepEqual(msg.updates, [{ channelID, version: sent[acked.length], code: 100 }])
        acked.push(msg.updates[0].version)
      } else {
        assert.equal(messageType, 'unregister')
        assert.equal(msg.channelID, channelID)
        assert.equal(msg.code, 200)
        calls.push('unregister')
        removed = true
        send({ messageType, status: 200, channelID })
      }
    })
  })
  try {
    server.listen(0, address)
    await once(server, 'listening')
    const port = server.address().port
    const tls = { host: address, port, servername: host, ca: mode === 'untrusted' ? [] : cert }
    const io = {
      socket(url, options) {
        assert.equal(url, relay)
        assert.equal(options.followRedirects, false)
        assert.equal(options.rejectUnauthorized, true)
        return new WebSocket('wss://' + address + ':' + port + '/', { ...options, ...tls, headers: { Host: host } })
      },
      https(url, options) {
        assert.equal(url, origin + path)
        assert.equal(options.rejectUnauthorized, true)
        return https.request({ ...options, ...tls, path, headers: { ...options.headers, Host: host } })
      }
    }
    const result = staging(host, config, io)
    if (mode === 'ok') {
      assert.match(await result, /3 ACKs.*410/)
      assert.deepEqual(acked, sent)
      assert.equal(sent.length, 3)
      assert.deepEqual(calls, ['hello', 'register', 'connected', 'empty', 'queued', 'resume', 'unregister', 'retired'])
    } else {
      await assert.rejects(result, error => {
        assert.match(error.message, /^Web Push preflight failed during /)
        assert.doesNotMatch(error.message, /disposable|unapproved|do-not-log|https?:|vapid|^[a-f0-9]{32}/)
        if (['new-identity', 'backoff', 'still-active'].includes(mode)) assert.match(error.message, /cleanup was unconfirmed/)
        return true
      })
      if (mode === 'untrusted' || mode === 'ws-cookie') assert.deepEqual(calls, [])
      else if (mode === 'backoff') assert.deepEqual(calls, ['hello', 'register'])
      else if (mode === 'new-identity') assert(!removed)
      else assert.equal(removed, true, mode)
      if (mode.startsWith('wrong-')) assert.deepEqual(calls, ['hello', 'register', 'unregister'])
    }
  } finally {
    for (const socket of peers.clients) socket.terminate()
    peers.close()
    server.closeAllConnections()
    await new Promise(done => server.close(done))
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'oa-push-operator-'))
  try {
    execFileSync(openssl, ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-subj', '/CN=' + host,
      '-addext', 'subjectAltName=DNS:' + host, '-keyout', 'key.pem', '-out', 'cert.pem'], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' }, timeout: 15000, stdio: 'ignore'
    })
    const cert = readFileSync(join(dir, 'cert.pem'))
    const key = readFileSync(join(dir, 'key.pem'))
    for (const mode of ['ok', 'untrusted', 'ws-cookie', 'wrong-host', 'wrong-path', 'redirect', 'cookie', 'oversize', 'bad-envelope', 'dropped', 'backoff', 'new-identity', 'still-active']) {
      await check(cert, key, mode)
    }
    console.log('Loopback Web Push preflight passed TLS, sender binding, encrypted and empty delivery, reconnect, cleanup and negative cases')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
