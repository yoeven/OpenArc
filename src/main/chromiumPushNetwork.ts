import type { Session } from 'electron'
import { once } from 'node:events'
import { Agent, request } from 'node:https'
import { connect, isIP, type LookupFunction, type Socket } from 'node:net'
import { connect as secure, type TLSSocket } from 'node:tls'
import { checkinURL, messagingHost, messageLimit, registerURL } from './chromiumPushProtocol'

// Electron's proxy / DNS lookups have no cancellation argument. Stop waiting
// when this attempt expires, even if Chromium hasn't resolved the lookup yet.
function lookupResult<T>(result: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const cancel = () => reject(signal.reason)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel))
  })
}

// Browser registration is privileged traffic. Use Chromium's proxy decisions
// and resolver, but keep device credentials out of extension webRequest events.
function resolver(session: Session): LookupFunction {
  return (host, options, done) => {
    session.resolveHost(host).then(({ endpoints }) => {
      const addresses = endpoints.map(({ address }) => ({ address, family: isIP(address) })).filter(x => x.family && (!options.family || options.family === x.family))
      if (!addresses.length) throw Error('No address for push connection')
      if (options.all) done(null, addresses)
      else done(null, addresses[0].address, addresses[0].family)
    }).catch(() => done(Error('Push DNS failed'), ''))
  }
}

async function read(socket: Socket, size: number, signal: AbortSignal): Promise<Buffer> {
  while (true) {
    signal.throwIfAborted()
    const value = socket.read(size)
    if (value) return value
    if (socket.destroyed || socket.readableEnded) throw Error('Closed proxy connection')
    await once(socket, 'readable', { signal })
  }
}

async function tunnel(socket: Socket, scheme: string, host: string, port: number, session: Session, signal: AbortSignal) {
  const destination = Buffer.from([port >> 8, port & 255])
  if (scheme === 'SOCKS5') {
    socket.write(Buffer.from([5, 1, 0]))
    if (!(await read(socket, 2, signal)).equals(Buffer.from([5, 0]))) throw Error('Proxy requires authentication')
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), Buffer.from(host), destination]))
    const response = await read(socket, 4, signal)
    if (response[0] !== 5 || response[1] !== 0 || response[2] !== 0) throw Error('SOCKS5 tunnel failed')
    const length = response[3] === 1 ? 4 : response[3] === 4 ? 16 : response[3] === 3 ? (await read(socket, 1, signal))[0] : 0
    if (!length) throw Error('Invalid SOCKS address')
    await read(socket, length + 2, signal)
  } else if (scheme === 'SOCKS' || scheme === 'SOCKS4') {
    const { endpoints } = await lookupResult(session.resolveHost(host, { queryType: 'A' }), signal)
    signal.throwIfAborted()
    const ip = endpoints.find(e => isIP(e.address) === 4)?.address
    if (!ip) throw Error('Expected an IPv4 address')
    socket.write(Buffer.concat([Buffer.from([4, 1]), destination, Buffer.from([...ip.split('.').map(Number), 0])]))
    const response = await read(socket, 8, signal)
    if (response[0] !== 0 || response[1] !== 90) throw Error('SOCKS4 tunnel failed')
  } else {
    socket.write('CONNECT ' + host + ':' + port + ' HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\n\r\n')
    let response = ''
    while (!response.endsWith('\r\n\r\n')) {
      response += (await read(socket, 1, signal)).toString('latin1')
      if (response.length > 8192) throw Error('Oversized proxy response')
    }
    if (!/^HTTP\/1\.[01] 200[ \r]/.test(response)) throw Error('Push tunnel failed')
  }
}

async function dial(session: Session, host: string, port: number, signal: AbortSignal): Promise<TLSSocket> {
  signal.throwIfAborted()
  const route = await lookupResult(session.resolveProxy('https://' + host + ':' + port + '/'), signal)
  signal.throwIfAborted()
  // Never convert an unsupported or failed proxy to a direct connection.
  const first = route.split(';')[0].trim()
  const proxy = /^(PROXY|HTTPS|SOCKS|SOCKS4|SOCKS5) (\[[a-f0-9:.]+\]|[a-zA-Z0-9_.-]+):(\d{1,5})$/.exec(first)
  if (first !== 'DIRECT' && !proxy) throw Error('Unsupported push proxy')
  const lookup = resolver(session)
  let socket: Socket | undefined
  try {
    if (proxy) {
      const name = proxy[2].replace(/^\[|\]$/g, '')
      const options = { host: name, port: Number(proxy[3]), signal, lookup }
      if (proxy[1] === 'HTTPS') {
        const proxyTls = secure({ ...options, servername: isIP(name) ? undefined : name, rejectUnauthorized: true })
        socket = proxyTls
        await once(proxyTls, 'secureConnect', { signal })
        if (!proxyTls.authorized) throw Error('Unverified push proxy')
      } else {
        socket = connect(options)
        await once(socket, 'connect', { signal })
      }
      socket.on('error', () => {})
      await tunnel(socket, proxy[1], host, port, session, signal)
    }
    signal.throwIfAborted()
    const tls = secure({ host, port, servername: host, socket, lookup, rejectUnauthorized: true })
    socket = tls
    tls.on('error', () => {})
    await once(tls, 'secureConnect', { signal })
    if (!tls.authorized) throw Error('Unverified push connection')
    return tls
  } catch (error) {
    socket?.destroy()
    throw error
  }
}

export async function messagingSocket(session: Session, signal: AbortSignal) {
  for (const port of [5228, 443]) {
    signal.throwIfAborted()
    const attempt = new AbortController()
    const timer = setTimeout(() => attempt.abort(), 6000).unref()
    try {
      return await dial(session, messagingHost, port, AbortSignal.any([signal, attempt.signal]))
    } catch {
      if (port === 443) throw Error('Could not connect to browser messaging')
    } finally {
      clearTimeout(timer)
    }
  }
  throw Error('No browser messaging port')
}

export class PushResponseError extends Error {
  constructor(readonly status: number) {
    super('Push service request failed')
  }
}

export async function post(session: Session, version: string, signal: AbortSignal, body: Buffer, authorization?: string): Promise<Buffer> {
  const url = new URL(authorization ? registerURL : checkinURL)
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)])
  const socket = await dial(session, url.hostname, 443, timeout)
  const agent = new Agent({ keepAlive: false, maxCachedSessions: 0 })
  agent.createConnection = () => socket
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      const headers: Record<string, string> = {
        'User-Agent': 'OpenArc Chromium/' + version + ' (macOS)',
        'Content-Length': String(body.byteLength),
        'Content-Type': authorization ? 'application/x-www-form-urlencoded' : 'application/x-protobuf'
      }
      if (authorization) headers.Authorization = authorization
      const req = request(url, { agent, signal: timeout, method: 'POST', headers }, res => {
        res.on('error', reject)
        if (res.statusCode !== 200) return reject(new PushResponseError(res.statusCode ?? 0))
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > messageLimit) res.destroy(Error('Oversized push response'))
          else chunks.push(chunk)
        })
        res.on('end', () => resolve(Buffer.concat(chunks)))
      })
      req.on('error', reject)
      req.end(body)
    })
  } finally {
    agent.destroy()
    socket.destroy()
  }
}
