// Run offline. All destinations, digests and key-shaped strings are synthetic.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { PassThrough, Readable } = require('node:stream')
const { render, run } = require('../../../../deploy/push/render.cjs')
const { health, stagingConfig } = require('../../../../deploy/push/preflight.cjs')
const { pushConfig } = require('../../../../build/push-config.cjs')

const registry = 'registry.relay-staging.org/team/'
const settings = {
  host: 'push.relay-staging.org',
  project: 'openarc-stage',
  instance: 'openarc-push',
  autoconnect: registry + 'autoconnect@sha256:' + 'a'.repeat(64),
  autoendpoint: registry + 'autoendpoint@sha256:' + 'b'.repeat(64)
}

const files = render(settings)
assert.deepEqual(files, render(settings))
assert.deepEqual(Object.keys(files).sort(), ['browser.env', 'compose.json', 'openarc-push.conf'])
const env = Object.fromEntries(files['browser.env'].trim().split('\n').map(line => line.split('=')))
assert.deepEqual(env, { OPENARC_PUSH_URL: 'wss://' + settings.host + '/', OPENARC_PUSH_ORIGIN: 'https://' + settings.host })
assert.deepEqual(pushConfig(env), { relay: env.OPENARC_PUSH_URL, origin: env.OPENARC_PUSH_ORIGIN })
assert.deepEqual(stagingConfig(settings.host, files['browser.env']), pushConfig(env))
for (const [host, input] of [
  ['localhost', files['browser.env']], ['another.relay-staging.org', files['browser.env']], ['fcm.googleapis.com', files['browser.env']],
  [settings.host, files['browser.env'].replace('wss:', 'ws:')], [settings.host, files['browser.env'].replace('https:', 'https://other.invalid/?')],
  [settings.host, files['browser.env'] + 'EXTRA=do-not-echo\n']
]) assert.throws(() => stagingConfig(host, input), error => !error.message.includes('do-not-echo'))

async function checkHealth() {
  const checks = ['http://127.0.0.1:8080/health', 'http://127.0.0.1:8082/health']
  for (const mode of ['ok', 'offline', 'status', 'version', 'http', 'connections', 'message', 'router', 'malformed', 'oversize']) {
    const requests = []
    const result = health({ http(url, options) {
      assert.equal(options.method, 'GET')
      assert.equal(options.agent, false)
      assert.equal(options.headers, undefined)
      requests.push(url)
      const request = new PassThrough()
      request.once('finish', () => {
        if (mode === 'offline') return request.destroy(Error('do-not-echo'))
        const data = { status: mode === 'status' ? 'ERROR' : 'OK', version: mode === 'version' ? '1.85.0' : '1.86.0' }
        if (url === checks[0] && mode !== 'connections') data.connections = 0
        if (url === checks[1]) {
          if (mode !== 'router') data.router_table = { status: 'OK' }
          data.message_table = mode === 'message' ? { status: 'NOT OK', cause: 'do-not-echo' } : { status: 'OK' }
        }
        const text = mode === 'malformed' ? 'do-not-echo' : JSON.stringify(data) + (mode === 'oversize' ? ' '.repeat(16385) : '')
        const response = Readable.from([Buffer.from(text)])
        response.headers = {}
        response.statusCode = mode === 'http' ? 503 : 200
        request.emit('response', response)
      })
      return request
    } })
    if (mode === 'ok') assert.match(await result, /Both Autopush 1\.86\.0/)
    else await assert.rejects(result, error => /health check failed/.test(error.message) && !error.message.includes('do-not-echo'))
    assert.deepEqual(requests, ['ok', 'router', 'message'].includes(mode) ? checks : checks.slice(0, 1))
  }
}

const { services, secrets } = JSON.parse(files['compose.json'])
assert.deepEqual(Object.keys(services).sort(), ['autoconnect', 'autoendpoint'])
assert.deepEqual(secrets, {
  crypto_keys: { file: '/run/openarc-push/crypto_keys' },
  auth_keys: { file: '/run/openarc-push/auth_keys' }
})
assert.deepEqual(services.autoconnect.secrets, ['crypto_keys'])
assert.deepEqual(services.autoendpoint.secrets, ['crypto_keys', 'auth_keys'])
const connect = services.autoconnect.environment
const endpoint = services.autoendpoint.environment
assert.equal(connect.AUTOCONNECT__ROUTER_HOSTNAME, 'autoconnect')
assert.equal(connect.AUTOCONNECT__ROUTER_PORT, '8081')
assert.equal(connect.AUTOCONNECT__ENDPOINT_PORT, '443')
assert.equal(connect.AUTOCONNECT__ENDPOINT_SCHEME + '://' + connect.AUTOCONNECT__ENDPOINT_HOSTNAME, env.OPENARC_PUSH_ORIGIN)
assert.equal(endpoint.AUTOEND__ENDPOINT_URL, env.OPENARC_PUSH_ORIGIN)
assert.equal(endpoint.AUTOEND__HOST, '0.0.0.0')
assert.equal(connect.AUTOCONNECT__DB_SETTINGS, endpoint.AUTOEND__DB_SETTINGS)
assert.deepEqual(JSON.parse(endpoint.AUTOEND__DB_SETTINGS), {
  table_name: 'projects/openarc-stage/instances/openarc-push/tables/autopush',
  app_profile_id: 'openarc',
  router_family: 'router',
  message_family: 'message',
  message_topic_family: 'message_topic'
})

for (const [role, service] of Object.entries(services)) {
  const port = role === 'autoconnect' ? '8080' : '8082'
  const prefix = role === 'autoconnect' ? 'AUTOCONNECT__' : 'AUTOEND__'
  assert.equal(service.image, settings[role])
  assert.deepEqual(service.ports, ['127.0.0.1:' + port + ':' + port])
  assert.equal(service.environment[prefix + 'PORT'], port)
  assert.equal(service.environment[prefix + 'DB_DSN'], 'grpc://bigtable.googleapis.com:443')
  assert.equal(service.environment[prefix + 'DISABLE_SENTRY'], 'true')
  assert.equal(service.environment.RUST_LOG, 'error')
  assert.doesNotMatch(JSON.stringify(service.environment), /KEYS?|EMULATOR|CREDENTIAL|TOKEN|SECRET/)
  assert.equal(service.user, '10001:10001')
  assert.equal(service.read_only, true)
  assert.deepEqual(service.cap_drop, ['ALL'])
  assert.deepEqual(service.security_opt, ['no-new-privileges:true'])
  assert.deepEqual(service.entrypoint.slice(0, 2), ['/bin/sh', '-euc'])
  assert.doesNotMatch(service.entrypoint[2].replaceAll('$$', ''), /\$/)
  assert.ok(service.entrypoint[2].endsWith('exec /app/bin/' + role))
}

const proxy = files['openarc-push.conf']
assert.match(proxy, /^server_names_hash_bucket_size 512;/)
assert.ok(proxy.includes('server_name ' + settings.host + ';'))
assert.match(proxy, /ssl_protocols TLSv1\.2 TLSv1\.3;/)
assert.match(proxy, /ssl_reject_handshake on;/)
assert.match(proxy, /if \(\$request_uri != \$uri\) \{ return 404; \}/)
assert.deepEqual(proxy.match(/location [^{]+/g), ['location = / ', 'location ~ ^/wpush/v2/[A-Za-z0-9_-]+$ ', 'location / '])
assert.match(proxy, /location = \/ \{[\s\S]+?\$request_method != GET[\s\S]+?\$http_upgrade !~\* \^websocket\$[\s\S]+?proxy_pass http:\/\/127\.0\.0\.1:8080;/)
assert.match(proxy, /location ~ [^\n]+[\s\S]+?\$request_method != POST[\s\S]+?proxy_pass http:\/\/127\.0\.0\.1:8082;/)
assert.match(proxy, /location \/ \{ return 404; \}/)
assert.equal(proxy.match(/proxy_pass /g).length, 2)
assert.equal(proxy.match(/access_log off;/g).length, 2)
assert.equal(proxy.match(/proxy_set_header Cookie "";/g).length, 2)
assert.doesNotMatch(proxy, /8081|metrics|registration|health/)

for (const host of ['localhost', '127.0.0.1', '[::1]', 'internal', 'push.local', 'push.home.arpa', 'push.invalid', 'push.test', 'push.example.org',
  'push.onion', 'co.uk', 'push..com', 'xn--a.net', 'Push.relay-staging.org', 'push.relay-staging.org.', 'https://push.relay-staging.org',
  'push.relay-staging.org:8443', 'push.relay-staging.org/ws', 'push.relay-staging.org?token', 'user@push.example.test',
  'push.relay-staging.org;\ninclude other.conf', 'push.relay-staging.org\n', 'a'.repeat(64) + '.org']) {
  assert.throws(() => render({ ...settings, host }))
}
for (const extra of [{ crypto_keys: 'do-not-echo' }, { BIGTABLE_EMULATOR_HOST: 'localhost' }, { project: '12345' }, { project: 'space project' },
  { project: 'unsafe/instances' }, { project: 'g'.repeat(31) }, { instance: 'test' }, { instance: 'test/../../other' }, { instance: 'end-' },
  { instance: null }, { autoconnect: settings.autoendpoint }, { autoconnect: settings.autoconnect.replace('a'.repeat(64), 'b'.repeat(64)) },
  { autoconnect: registry + 'autoconnect:latest' }, { autoconnect: 'user:password@' + settings.autoconnect }, { autoendpoint: settings.autoendpoint + ' ' },
  { autoendpoint: settings.autoendpoint.slice(0, -1) }, { autoendpoint: settings.autoendpoint.replace('b'.repeat(64), '0'.repeat(64)) }]) {
  assert.throws(() => render({ ...settings, ...extra }), error => !error.message.includes('do-not-echo'))
}

const tmp = mkdtempSync(join(tmpdir(), 'openarc-relay-'))
try {
  const out = join(tmp, 'config')
  const json = JSON.stringify(settings)
  const verify = () => run(['--check', out], json)
  assert.throws(() => run([], json))
  assert.throws(() => run([out], '{"do-not-echo"'), error => !error.message.includes('do-not-echo'))
  assert.throws(() => run([__dirname], json), /outside the source tree/)
  run([out], json)
  verify()
  assert.throws(() => run([out], json), { code: 'EEXIST' })
  assert.throws(() => run(['--check', out], JSON.stringify({ ...settings, project: 'different' })))
  const file = join(out, 'browser.env')
  const other = join(tmp, 'other')
  assert.equal(readFileSync(file, 'utf8'), files['browser.env'])
  writeFileSync(file, files['browser.env'].replace('wss:', 'ws:'))
  assert.throws(verify)
  unlinkSync(file)
  writeFileSync(other, files['browser.env'])
  symlinkSync(other, file)
  assert.throws(verify)
  unlinkSync(file)
  linkSync(other, file)
  assert.throws(verify)
  unlinkSync(other)
  verify()
  writeFileSync(join(out, 'unexpected'), 'extra')
  assert.throws(verify)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

// Substitute in-memory input before executing the shell. No mounted files or relay binaries are used.
function checkStartup(role) {
  const [shell, flag, encoded] = services[role].entrypoint
  const command = encoded.replaceAll('$$', () => '$')
    .replaceAll(/< \/run\/secrets\/(\w+)/g, (_, key) => '<<EOF\n$' + key + '\nEOF')
    .replace('exec /app/bin/' + role, role === 'autoconnect'
      ? 'test "$AUTOCONNECT__CRYPTO_KEYS" = "$expectedCrypto" || exit 42'
      : 'test "$AUTOEND__CRYPTO_KEYS" = "$expectedCrypto" && test "$AUTOEND__AUTH_KEYS" = "$expectedAuth" || exit 42')
  assert.doesNotMatch(command, /\/run\/|\/app\/|\bexec\b/)
  const first = 'A'.repeat(43) + '='
  const second = '_'.repeat(42) + 'A='
  const auth = '-'.repeat(42) + 'A='
  const pair = first + '\n' + second
  const execute = (crypto_keys, auth_keys, success) => {
    const expectedCrypto = '[' + crypto_keys.replaceAll('\n', ',') + ']'
    const expectedAuth = '[' + auth_keys.replaceAll('\n', ',') + ']'
    const result = spawnSync(shell, [flag, command], { env: { expectedCrypto, expectedAuth, crypto_keys, auth_keys }, timeout: 2000, encoding: 'utf8' })
    assert.equal(result.stdout, '')
    assert.equal(result.stderr, '')
    assert.equal(result.status, success ? 0 : 1)
  }
  execute(first, auth, true)
  execute(pair, auth, true)
  execute(first, auth + '\n' + second, true)
  const badPadding = 'A'.repeat(42) + 'B='
  for (const invalid of ['', 'short', badPadding, first.slice(0, -1), first.replace('=', 'A'), first.replace('A', '!'), first + '\n' + first, pair + '\n']) {
    execute(invalid, auth, false)
  }
  if (role === 'autoendpoint') {
    execute(pair, '', false)
    execute(pair, badPadding, false)
    execute(pair, second, false)
    execute(pair, auth + '\n' + auth, false)
  }
}
if (process.argv.includes('--startup')) {
  checkStartup('autoconnect')
  checkStartup('autoendpoint')
}
checkHealth().then(() => {
  console.log('Offline Web Push deployment and health checks passed' + (process.argv.includes('--startup') ? ' with simulated startup' : ''))
})
