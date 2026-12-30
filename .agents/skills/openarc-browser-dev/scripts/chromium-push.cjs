// Offline compatibility fixture. Never forwards actual browser identifiers.
const assert = require('node:assert/strict')
const { default: Pbf } = require('pbf')
const { decode } = require('./chromium-frame.cjs')
const category = 'com.openarc.test'
const sender = 'sender'
const subtype = 'wp:https://example.test/#00000000-0000-4000-8000-000000000-V2'

function encode(version, payload, entries, from = sender) {
  const message = new Pbf()
  message.writeStringField(3, from)
  message.writeStringField(5, category)
  for (const entry of entries) {
    message.writeMessage(7, ([key, value], field) => {
      field.writeStringField(1, key)
      field.writeStringField(2, value)
    }, entry)
  }
  message.writeStringField(9, version)
  message.writeVarintField(10, 7)
  if (payload) message.writeBytesField(21, payload)
  const frame = new Pbf()
  frame.writeVarint(8)
  frame.writeBytes(message.finish())
  return Buffer.from(frame.finish())
}

if (require.main === module) {
  // Serialized independently with protoc 35.1 and Chromium 156's mcs.proto.
  const reference = Buffer.from('08b0011a0673656e6465722a10636f6d2e6f70656e6172632e746573743a480a0773756274797065123d77703a68747470733a2f2f6578616d706c652e746573742f2330303030303030302d303030302d343030302d383030302d3030303030303030302d56323a130a0c6d6573736167655f74797065120367636d3a1d0a10636f6e74656e742d656e636f64696e67120961657331323867636d4a07666978747572655007aa010a63697068657274657874', 'hex')
  const registrations = new Map([[subtype, { channelID: 'local', sender }]])
  const read = frame => decode(frame, category, registrations)
  const payload = Buffer.from('ciphertext')
  const metadata = [['subtype', subtype], ['message_type', 'gcm'], ['content-encoding', 'aes128gcm']]
  const message = { messageType: 'notification', channelID: 'local', version: 'fixture', headers: {} }
  assert.deepEqual(encode('fixture', payload, metadata), reference)
  assert.deepEqual(read(reference), { ...message, headers: { encoding: 'aes128gcm' }, data: payload.toString('base64url') })
  const binary = Buffer.from([0, 128, 255, 1, 0])
  assert.deepEqual(read(encode('opaque', binary, metadata)), { ...message, version: 'opaque', headers: { encoding: 'aes128gcm' }, data: binary.toString('base64url') })
  assert.deepEqual(read(encode('fixture', null, [metadata[0]])), message)
  assert.deepEqual(read(encode('legacy', payload, [metadata[0], ['encryption', 'salt=test'], ['crypto-key', 'dh=test']])).headers,
    { encoding: 'aesgcm', encryption: 'salt=test', crypto_key: 'dh=test' })
  assert.equal(decode(reference, 'other', registrations), undefined)
  assert.equal(decode(reference, category, new Map()), undefined)
  for (let i = 0; i < reference.length; i++) assert.equal(read(reference.subarray(0, i)), undefined)
  for (const invalid of [
    Buffer.concat([reference, reference]), Buffer.alloc(16385, 8), Buffer.from([8, 2, 26, 9]),
    Buffer.from([7, ...reference.subarray(1)]), encode('', payload, metadata), encode('x', payload, metadata, 'other'),
    encode('x', payload, [metadata[0]]), encode('x', null, metadata), encode('x', payload, [...metadata, metadata[0]]),
    encode('x', null, [metadata[0], ['message_type', 'deleted_messages']]), encode('x', null, [metadata[0], ['message_type', 'send_error']])
  ]) assert.equal(read(invalid), undefined)
  checkReceiver().then(() => {
    console.log('Chromium frames, browser registration, empty pushes, invalid inputs, DNS, TLS and proxy isolation passed')
  }).catch(error => {
    console.error(error)
    process.exitCode = 1
  })
}

async function checkReceiver() {
  const { compile, protocol, frame, packet, checkinReply, configReply } = require('./chromium-push-fixture.cjs')
  const identity = protocol.readCheckin(checkinReply)
  assert.equal(Buffer.from(identity, 'base64url').toString('hex'), 'efcdab89674523611032547698badcfe')
  assert(protocol.validIdentity(identity))
  for (const invalid of ['', identity + '=', Buffer.alloc(16).toString('base64url')]) assert(!protocol.validIdentity(invalid))
  assert.throws(() => protocol.readCheckin(Buffer.concat([checkinReply, checkinReply])))
  assert.throws(() => protocol.readCheckin(Buffer.from([8, ...Array(9).fill(128), 2])))
  for (let i = 0; i < checkinReply.length; i++) assert.throws(() => protocol.readCheckin(checkinReply.subarray(0, i)))
  const instance = protocol.instanceID()
  assert(protocol.validInstance(instance))
  for (const invalid of [null, '', instance + '=', 'AAAAAAAAAAA', 'cAAAAAAAAAB']) assert(!protocol.validInstance(invalid))
  const token = 'test:push_123-abc'
  const endpoint = protocol.readRegistration(Buffer.from('token=' + token + '\n'))
  assert.equal(endpoint, 'https://fcm.googleapis.com/wp/' + token)
  assert(protocol.validEndpoint(endpoint))
  for (const invalid of [endpoint + '?a', endpoint.replace('/wp/', '/preprod/wp/'), endpoint + '/extra']) assert(!protocol.validEndpoint(invalid))
  for (const invalid of ['token=', 'token=x\ntoken=y', 'token=x/y', 'Error=INVALID_SENDER']) assert.throws(() => protocol.readRegistration(Buffer.from(invalid)))
  assert(protocol.removalConfirmed(Buffer.from('token=')))
  assert(protocol.removalConfirmed(Buffer.from('token=wp:https://example.test/#retired')))
  assert(!protocol.removalConfirmed(Buffer.from('token=\nError=INVALID_SENDER')))
  for (const invalid of [[8, 1], [10, 0, 26, 0], [10, 0, 10, 0]]) assert.throws(() => protocol.readLogin(Buffer.from(invalid)))
  for (const invalid of [[39], [41, 8, 129, 128, 4], [41, 8, 128, 128, 128]]) assert.throws(() => new protocol.Frames().read(Buffer.from(invalid)))
  const binding = { channel: 'local', key: sender, origin: 'https://example.test', instance }
  const form = new URLSearchParams({ sender, 'X-subtype': subtype })
  const login = new protocol.Frames()
  const frames = [configReply, packet(form, 'empty', null, ''), frame(0, Buffer.alloc(0))].flatMap(bytes => login.read(bytes))
  assert.deepEqual(frames.map(x => x.tag), [3, 8, 0])
  assert.deepEqual(protocol.notification(frames[1].body, new Map([[subtype, binding]])), { binding, id: 'empty', data: undefined, headers: {} })

  const { Duplex } = require('node:stream')
  const seen = []
  const routes = []
  let route = 'DIRECT'
  let rejectTls = false
  let response = ''
  const session = {
    async resolveHost(host) {
      assert.equal(host, 'mtalk.google.com')
      return { endpoints: [{ address: '192.0.2.1' }, { address: '2001:db8::1' }] }
    },
    async resolveProxy(url) {
      routes.push(url)
      return route
    }
  }
  function dial(options, tls) {
    const writes = []
    const socket = new Duplex({ read() {}, write(chunk, _, done) { writes.push(chunk); done() } })
    socket.authorized = !rejectTls
    if (response) socket.push(Buffer.from(response))
    seen.push({ options, socket, tls, writes })
    queueMicrotask(() => socket.emit(tls ? 'secureConnect' : 'connect'))
    return socket
  }
  const { messagingSocket } = compile('chromiumPushNetwork', {
    './chromiumPushProtocol': protocol,
    'node:events': require('node:events'),
    'node:https': {},
    'node:net': { isIP: require('node:net').isIP, connect: opts => dial(opts, false) },
    'node:tls': { connect: opts => dial(opts, true) }
  })
  const run = () => messagingSocket(session, AbortSignal.timeout(2000))
  const direct = await run()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].options.rejectUnauthorized, true)
  assert.equal(seen[0].options.servername, 'mtalk.google.com')
  const addresses = await require('node:util').promisify(seen[0].options.lookup)('mtalk.google.com', { all: true })
  assert.deepEqual(addresses.map(x => x.family), [4, 6])
  direct.destroy()
  rejectTls = true
  await assert.rejects(run(), /Could not connect/)
  assert.deepEqual(routes.splice(0), ['https://mtalk.google.com:5228/', 'https://mtalk.google.com:5228/', 'https://mtalk.google.com:443/'])
  assert(seen.splice(0).every(x => x.socket.destroyed))
  rejectTls = false

  route = 'QUIC proxy.test:8443; DIRECT'
  await assert.rejects(run(), /Could not connect/)
  assert.equal(seen.length, 0)
  route = 'PROXY proxy.test:8080; DIRECT'
  response = 'HTTP/1.1 407 Proxy Authentication Required\r\n\r\n'
  await assert.rejects(run(), /Could not connect/)
  assert.equal(seen.length, 2)
  assert(seen.splice(0).every(x => x.options.host === 'proxy.test' && x.socket.destroyed && !x.tls))
  for (const [scheme, reply] of [
    ['PROXY', 'HTTP/1.1 200 OK\r\n\r\n'], ['HTTPS', 'HTTP/1.1 200 OK\r\n\r\n'],
    ['SOCKS4', [0, 90, 0, 0, 0, 0, 0, 0]], ['SOCKS5', [5, 0, 5, 0, 0, 1, 0, 0, 0, 0, 0, 0]]
  ]) {
    route = scheme + ' proxy.test:8080'
    response = reply
    const tunnel = await run()
    assert.equal(seen.length, 2)
    const [proxy, secure] = seen.splice(0)
    assert.equal(proxy.tls, scheme === 'HTTPS')
    assert.equal(proxy.options.host, 'proxy.test')
    assert.equal(secure.options.socket, proxy.socket)
    assert.equal(secure.options.servername, 'mtalk.google.com')
    if (!scheme.startsWith('SOCKS')) assert.equal(proxy.writes[0].toString(), 'CONNECT mtalk.google.com:5228 HTTP/1.1\r\nHost: mtalk.google.com:5228\r\n\r\n')
    proxy.socket.destroy()
    tunnel.destroy()
  }
  route = new Promise(() => {})
  const controller = new AbortController()
  const pending = messagingSocket(session, controller.signal)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(seen.length, 0)
}
