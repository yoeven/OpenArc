// Real ephemeral loopback callbacks. The system browser and all Google requests are synthetic.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { createServer, request } = require('node:http')
const ts = require('typescript')

const { outputText } = ts.transpileModule(readFileSync('src/main/driveUpload.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 }
})
const load = Function('exports', 'require', 'fetch', 'AbortSignal', outputText)
const client = '1234567890-fixture.apps.googleusercontent.com'
const scope = 'https://www.googleapis.com/auth/drive.file'
const endpoint = 'https://www.googleapis.com/upload/drive/v3/files'
const session = endpoint + '?uploadType=resumable&upload_id=fixture-session'
const name = 'Report “α”.pdf'
const code = 'fixture/authorization+code'
const fileId = 'fixture_File-ID123'
const token = { token_type: 'Bearer', scope, access_token: 'fixture-token', refresh_token: 'fixture-refresh' }
const pdf = Buffer.from('%PDF-1.7\n\0binary\n%%EOF')
const listeners = new Set()

function callback(port, path, host, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method, agent: false, headers: host ? { Host: host } : {} }, response => {
      let text = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, text }))
    })
    req.on('error', reject)
    req.end()
  })
}

function start(options = {}) {
  const abort = new AbortController()
  const deadline = new AbortController()
  const mockSignal = { any: signals => AbortSignal.any(signals), timeout(ms) {
    assert.ok(ms > 0 && ms <= 5 * 60_000)
    return deadline.signal
  } }
  let opened, listener
  const ready = new Promise(resolve => { opened = resolve })
  const calls = []
  const modules = {
    'node:crypto': require('node:crypto'),
    'node:http': { createServer(...args) {
      assert.equal(listener, undefined)
      listener = createServer(...args)
      listeners.add(listener)
      listener.once('close', () => listeners.delete(listener))
      return listener
    } },
    electron: { shell: { async openExternal(url) {
      opened(new URL(url))
      if (options.openError) throw Error('fixture-browser-error ' + url)
    } } }
  }
  const api = {}
  const google = async (url, init) => {
    const step = calls.push({ url, ...init })
    if (step === options.abortAt) abort.abort(Error('fixture-secret'))
    if (step === options.refuseAt) return Response.json({ message: 'fixture-secret' }, { status: 403 })
    if (step === options.redirectAt) return Response.redirect('https://other.invalid/fixture')
    if (step === options.failAt) throw Error('fixture transport failure ' + url)
    if (step === 1) return Response.json(options.token ?? token)
    if (step === 2) return new Response(null, { headers: { Location: options.location ?? session } })
    return Response.json({ id: options.id ?? fileId, webViewLink: 'https://other.invalid/fixture' })
  }
  load(api, key => {
    assert.ok(Object.hasOwn(modules, key))
    return modules[key]
  }, google, mockSignal)
  if (options.preAbort) abort.abort(Error('fixture-secret'))
  const result = api.uploadDrivePdf(options.client ?? client, options.name ?? name, options.bytes ?? pdf, abort.signal)
    .then(value => ({ value }), error => ({ error }))
  return {
    ready, result, calls, abort, deadline,
    async finish(errorName, count) {
      const outcome = await result
      assert.equal(listener?.listening ?? false, false)
      assert.equal(calls.length, count)
      for (const call of calls) {
        assert.equal(call.redirect, 'error')
        assert.equal(call.credentials, 'omit')
        assert.equal(call.cache, 'no-store')
        assert.ok(call.signal instanceof AbortSignal)
      }
      if (errorName) {
        assert.equal(outcome.error?.name, errorName)
        assert.doesNotMatch(outcome.error.message, /fixture|http|\.apps\.googleusercontent/i)
      } else assert.equal(outcome.value, 'https://drive.google.com/file/d/' + fileId + '/view')
    }
  }
}

async function begin(options) {
  const test = start(options)
  const url = await Promise.race([test.ready, test.result.then(() => assert.fail('No Google account picker'))])
  const params = url.searchParams
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(params.get('client_id'), client)
  assert.equal(params.get('response_type'), 'code')
  assert.equal(params.get('scope'), scope)
  assert.equal(params.get('access_type'), 'online')
  assert.equal(params.get('prompt'), 'select_account')
  assert.equal(params.get('code_challenge_method'), 'S256')
  assert.equal(params.has('client_secret') || params.has('code_verifier') || params.has('login_hint'), false)
  const redirect = params.get('redirect_uri')
  assert.match(redirect, /^http:\/\/127\.0\.0\.1:\d+\/$/)
  const port = new URL(redirect).port
  assert.ok(Number(port) > 0)
  const state = params.get('state')
  assert.match(state, /^[\w-]{43}$/)
  const path = '/?' + new URLSearchParams({ state, code, iss: 'https://accounts.google.com' })
  const send = (...args) => callback(port, ...args)
  const complete = async (query = path) => {
    const reply = await send(query)
    assert.equal(reply.status, 303)
    assert.equal(reply.headers.location, '/done')
    assert.equal(reply.headers['cache-control'], 'no-store')
    assert.equal(reply.headers['referrer-policy'], 'no-referrer')
    assert.equal(reply.text, '')
    assert.equal(test.calls.length, 0)
    assert.equal((await send(path)).status, 204)
    const done = await send('/done')
    assert.equal(done.status, 200)
    assert.equal(done.headers['cache-control'], 'no-store')
    assert.doesNotMatch(done.text, /fixture|state|code=/)
  }
  return { ...test, port, path, send, state, params, redirect, complete }
}

async function main() {
  for (const options of [{ client: 'invalid' }, { name: '../private.pdf' }, { bytes: new Uint8Array() }]) await start(options).finish('Error', 0)
  await start({ preAbort: true }).finish('AbortError', 0)
  const early = start()
  early.abort.abort(Error('fixture-secret'))
  await early.finish('AbortError', 0)
  await start({ openError: true }).finish('Error', 0)
  const bytes = Buffer.concat([pdf, Buffer.alloc(6 * 1024 * 1024)])
  const first = await begin({ bytes })
  const second = await begin()
  assert.notEqual(first.state, second.state)
  assert.notEqual(first.params.get('code_challenge'), second.params.get('code_challenge'))
  assert.notEqual(first.port, second.port)
  const { path, send } = first
  for (const wrong of [second.path, '/done', '/other' + path, path + '&state=other', path + '&code=other', path + '&error=access_denied', path.replace('accounts.google.com', 'other.invalid')]) {
    assert.equal((await send(wrong)).status, 204)
  }
  assert.equal((await send(path, 'other.invalid')).status, 204)
  assert.equal((await send(path, undefined, 'POST')).status, 204)
  await second.complete('/?error=access_denied&state=' + second.state)
  await second.finish('AbortError', 0)
  bytes.fill(0)
  await first.complete()
  await first.finish(null, 3)
  const [exchange, metadata, upload] = first.calls
  assert.equal(exchange.url, 'https://oauth2.googleapis.com/token')
  assert.equal(exchange.method, 'POST')
  const verifier = exchange.body.get('code_verifier')
  assert.match(verifier, /^[\w-]{43}$/)
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), first.params.get('code_challenge'))
  assert.deepEqual(Object.fromEntries(exchange.body), { grant_type: 'authorization_code', client_id: client, code, redirect_uri: first.redirect, code_verifier: verifier })
  assert.equal(metadata.url, endpoint + '?uploadType=resumable&fields=id')
  assert.equal(metadata.method, 'POST')
  assert.equal(metadata.headers.Authorization, 'Bearer ' + token.access_token)
  assert.equal(metadata.headers['X-Upload-Content-Type'], 'application/pdf')
  assert.equal(metadata.headers['X-Upload-Content-Length'], String(bytes.length))
  assert.deepEqual(JSON.parse(metadata.body), { name, mimeType: 'application/pdf' })
  assert.equal(upload.url, session)
  assert.equal(upload.method, 'PUT')
  assert.deepEqual(upload.headers, { 'Content-Type': 'application/pdf' })
  assert.equal(upload.body.length, bytes.length)
  assert.deepEqual(Buffer.from(upload.body.subarray(0, pdf.length)), pdf)

  const waiting = await begin()
  waiting.abort.abort(Error('fixture-secret'))
  await waiting.finish('AbortError', 0)
  const interrupted = await begin()
  assert.equal((await interrupted.send(interrupted.path)).status, 303)
  interrupted.abort.abort()
  await interrupted.finish('AbortError', 0)
  const expired = await begin()
  expired.deadline.abort()
  await expired.finish('TimeoutError', 0)
  const failure = async (options, count, expected = 'Error') => {
    const test = await begin(options)
    await test.complete()
    await test.finish(expected, count)
  }
  for (const step of [1, 2, 3]) {
    await failure({ abortAt: step }, step, 'AbortError')
    await failure({ refuseAt: step }, step)
    await failure({ redirectAt: step }, step)
    await failure({ failAt: step }, step)
  }
  for (const scope of ['', 'https://www.googleapis.com/auth/drive']) await failure({ token: { ...token, scope } }, 1)
  for (const location of ['http://www.googleapis.com/upload/drive/v3/files', session.replace('www.', 'other.'), session.replace('www.', 'user@www.'),
    session.replace('files', 'other'), session + '#bad', session + '&upload_id=other', endpoint]) await failure({ location }, 2)
  for (const id of ['', 'a/b', '../other', 'abc?d', 'test#file', ['file']]) await failure({ id }, 3)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(listeners.size, 0)
  console.log('Drive PDF upload checks passed with loopback callbacks and mocked Google requests')
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
  for (const listener of listeners) {
    listener.close()
    listener.closeAllConnections()
  }
})
