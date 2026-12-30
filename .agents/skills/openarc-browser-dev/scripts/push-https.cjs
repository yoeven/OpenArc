// Opt-in local proxy check. Synthetic relay peers, throwaway certificate and loopback sockets only.
const assert = require('node:assert/strict')
const { execFileSync, spawn } = require('node:child_process')
const { once } = require('node:events')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { request } = require('node:https')
const { tmpdir } = require('node:os')
const { isAbsolute, join } = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { WebSocket, WebSocketServer } = require('ws')
const { render } = require('../../../../deploy/push/render.cjs')

const [, , nginx, openssl] = process.argv
if (process.argv.length !== 4 || !isAbsolute(nginx) || !isAbsolute(openssl)) throw Error('Pass absolute paths to trusted NGINX and OpenSSL binaries')
const address = '127.0.0.1'
const host = 'push.relay-staging.org'
const settings = {
  host, project: 'relay-project', instance: 'messages',
  autoconnect: 'registry.relay-staging.org/autoconnect@sha256:' + 'a'.repeat(64),
  autoendpoint: 'registry.relay-staging.org/autoendpoint@sha256:' + 'b'.repeat(64)
}
const listen = async server => {
  server.listen(0, address)
  await once(server, 'listening')
  return server.address().port
}

async function check() {
  const dir = mkdtempSync(join(tmpdir(), 'oa-proxy-'))
  const env = { PATH: '/usr/bin:/bin', HOME: dir, TMPDIR: dir }
  const ingress = createServer()
  const connection = createServer()
  const sender = createServer()
  const backend = new WebSocketServer({ server: connection })
  let service
  let client
  try {
    const [port, socket, endpoint] = await Promise.all([listen(ingress), listen(connection), listen(sender)])
    execFileSync(openssl, ['req', '-x509', '-nodes', '-newkey', 'rsa:2048', '-days', '1', '-subj', '/CN=' + host, '-addext', 'subjectAltName=DNS:' + host,
      '-keyout', 'privkey.pem', '-out', 'fullchain.pem'], { cwd: dir, env, timeout: 15000, stdio: 'ignore' })
    const conf = render(settings)['openarc-push.conf']
      .replaceAll('listen 443 ', 'listen ' + address + ':' + port + ' ')
      .replaceAll('/run/openarc-push/', './')
      .replace(':8080;', ':' + socket + ';').replace(':8082;', ':' + endpoint + ';')
    assert.deepEqual(conf.match(/\blisten \S+/g), Array(2).fill('listen ' + address + ':' + port))
    writeFileSync(join(dir, 'nginx.conf'), 'pid nginx.pid; error_log stderr; events {} http {\n' + conf + '}\n')
    const flags = ['-e', 'stderr', '-p', dir + '/', '-c', 'nginx.conf', '-g', 'daemon off; master_process off;']
    execFileSync(nginx, [...flags, '-t'], { cwd: dir, env, timeout: 5000, stdio: ['ignore', 'ignore', 'pipe'] })
    await new Promise(resolve => ingress.close(resolve))
    service = spawn(nginx, flags, { cwd: dir, env, stdio: ['ignore', 'ignore', 'inherit'] })
    await once(service, 'spawn')

    const tls = { host: address, port, servername: host, ca: readFileSync(join(dir, 'fullchain.pem')), agent: false }
    const send = (path, data, headers = {}) => new Promise((resolve, reject) => {
      const req = request({ ...tls, path, method: data ? 'POST' : 'GET', headers: { Host: host, ...headers } }, res => {
        res.resume()
        res.once('end', () => resolve({ status: res.statusCode, headers: res.headers }))
      })
      req.on('error', reject)
      req.setTimeout(3000, () => req.destroy(Error('Proxy timeout')))
      req.end(data)
    })
    for (let i = 0; ; i++) {
      try {
        assert.equal((await send('/health')).status, 404)
        break
      } catch (error) {
        if (error.code !== 'ECONNREFUSED' || service.exitCode !== null || i >= 50) throw error
        await wait(25)
      }
    }

    let handshake
    backend.on('connection', (peer, req) => {
      handshake = req.headers
      peer.once('message', bytes => peer.send(bytes))
    })
    const headers = { Host: host, Cookie: 'test=local', Authorization: 'fixture' }
    client = new WebSocket('wss://' + address + ':' + port + '/', { ...tls, headers, handshakeTimeout: 3000 })
    await once(client, 'open', { signal: AbortSignal.timeout(4000) })
    const echo = once(client, 'message', { signal: AbortSignal.timeout(3000) })
    client.send('hello')
    assert.equal((await echo)[0].toString(), 'hello')
    assert.equal(handshake.host, host)
    assert.equal(handshake.cookie, undefined)
    assert.equal(handshake.authorization, undefined)
    client.close()
    await once(client, 'close', { signal: AbortSignal.timeout(3000) })

    const route = '/wpush/v2/mock_token-01'
    const body = Buffer.alloc(4096, 0x61)
    const posts = []
    sender.on('request', (req, res) => {
      const chunks = []
      req.on('data', bytes => chunks.push(bytes))
      req.once('end', () => {
        posts.push({ headers: req.headers, path: req.url, body: Buffer.concat(chunks) })
        res.writeHead(201, { 'Set-Cookie': 'upstream=fixture' }).end()
      })
    })
    const sent = await send(route, body, { ...headers, TTL: '60', 'Content-Encoding': 'aes128gcm' })
    assert.equal(sent.status, 201)
    assert.equal(sent.headers['set-cookie'], undefined)
    assert.equal((await send(route)).status, 405)
    assert.equal((await send(route + '?extra=1', body)).status, 404)
    assert.equal((await send('/health', body)).status, 404)
    assert.equal((await send(route, Buffer.alloc(8193))).status, 413)
    assert.equal(posts.length, 1)
    assert.equal(posts[0].path, route)
    assert.deepEqual(posts[0].body, body)
    assert.equal(posts[0].headers.ttl, '60')
    assert.equal(posts[0].headers.authorization, 'fixture')
    assert.equal(posts[0].headers['content-encoding'], 'aes128gcm')
    assert.equal(posts[0].headers.cookie, undefined)
    console.log('Loopback TLS, WebSocket, opaque payload, routing, body limit and forwarding checks passed')
  } finally {
    client?.terminate()
    for (const peer of backend.clients) peer.terminate()
    backend.close()
    for (const server of [ingress, connection, sender]) {
      server.closeAllConnections()
      if (server.listening) server.close()
    }
    if (service?.pid && service.exitCode === null && service.signalCode === null) {
      const exited = once(service, 'exit', { signal: AbortSignal.timeout(5000) })
      service.kill('SIGTERM')
      await exited
    }
    rmSync(dir, { recursive: true })
  }
}

check().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
