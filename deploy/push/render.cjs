const { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } = require('node:fs')
const { basename, dirname, join, resolve, sep } = require('node:path')
const { publicHost, pushConfig } = require('../../build/push-config.cjs')

function validate(input) {
  const fields = ['host', 'project', 'instance', 'autoconnect', 'autoendpoint']
  if (!input || Object.keys(input).length !== fields.length || !fields.every(field => Object.hasOwn(input, field) && typeof input[field] === 'string')) {
    throw Error('Supply exactly host, project, instance, autoconnect and autoendpoint as JSON strings.')
  }
  if (!publicHost(input.host)) throw Error('Use a canonical public DNS name without a scheme, port or path.')
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(input.project) || /google|ssl|undefined|null/.test(input.project)) throw Error('Invalid project ID.')
  if (!/^[a-z][a-z0-9-]{4,31}[a-z0-9]$/.test(input.instance)) throw Error('Invalid instance ID.')
  for (const role of ['autoconnect', 'autoendpoint']) {
    const image = input[role]
    const match = image.match(/^([a-z0-9.-]+)\/(?:[a-z0-9]+(?:[._-][a-z0-9]+)*\/)*(autoconnect|autoendpoint)@sha256:([a-f0-9]{64})$/)
    if (!match || match[2] !== role || !publicHost(match[1]) || image.split('@')[0].length > 255 || /^0+$/.test(match[3])) {
      throw Error('Supply a digest-pinned registry path ending in /' + role + '@sha256:<digest>.')
    }
  }
  if (input.autoconnect.slice(-64) === input.autoendpoint.slice(-64)) throw Error('Expected distinct image digests.')
}

// The daemons generate unrelated random defaults when a crypto key list is missing.
// Build their bracketed lists inside the container, after Compose interpolation.
function entrypoint(role) {
  const command = `unset BIGTABLE_EMULATOR_HOST SENTRY_DSN
seen=
load_keys() {
  list=
  key=
  while IFS= read -r key || [ -n "$key" ]; do
    [ "\${#key}" -eq 44 ] && [ "$key" != "\${key%=}" ] || exit 1
    case "\${key%=}" in *[!a-zA-Z0-9_-]*) exit 1 ;; esac
    case "$key" in *[AEIMQUYcgkosw048]=) ;; *) exit 1 ;; esac
    case "$seen" in *",$key,"*) exit 1 ;; esac
    seen="$seen,$key,"
    list="\${list:+$list,}$key"
    key=
  done
  [ -n "$list" ] || exit 1
}
load_keys < /run/secrets/crypto_keys
${role === 'autoconnect' ? 'export AUTOCONNECT__CRYPTO_KEYS="[$list]"' : `export AUTOEND__CRYPTO_KEYS="[$list]"
load_keys < /run/secrets/auth_keys
export AUTOEND__AUTH_KEYS="[$list]"`}
exec /app/bin/${role}`
  return ['/bin/sh', '-euc', command.replaceAll('$', () => '$$')]
}

function compose(input, origin) {
  const db = JSON.stringify({
    table_name: `projects/${input.project}/instances/${input.instance}/tables/autopush`,
    app_profile_id: 'openarc',
    router_family: 'router',
    message_family: 'message',
    message_topic_family: 'message_topic'
  })
  const service = (role, port, prefix, settings) => ({
    image: input[role],
    entrypoint: entrypoint(role),
    user: '10001:10001',
    read_only: true,
    cap_drop: ['ALL'],
    security_opt: ['no-new-privileges:true'],
    restart: 'unless-stopped',
    ports: [`127.0.0.1:${port}:${port}`],
    secrets: role === 'autoconnect' ? ['crypto_keys'] : ['crypto_keys', 'auth_keys'],
    environment: {
      RUST_LOG: 'error',
      [prefix + 'PORT']: String(port),
      [prefix + 'DB_DSN']: 'grpc://bigtable.googleapis.com:443',
      [prefix + 'DB_SETTINGS']: db,
      [prefix + 'DISABLE_SENTRY']: 'true',
      ...settings
    }
  })
  return {
    name: 'openarc-push',
    services: {
      autoconnect: service('autoconnect', 8080, 'AUTOCONNECT__', {
        AUTOCONNECT__ROUTER_HOSTNAME: 'autoconnect',
        AUTOCONNECT__ROUTER_PORT: '8081',
        AUTOCONNECT__ENDPOINT_SCHEME: 'https',
        AUTOCONNECT__ENDPOINT_HOSTNAME: input.host,
        AUTOCONNECT__ENDPOINT_PORT: '443'
      }),
      autoendpoint: service('autoendpoint', 8082, 'AUTOEND__', {
        AUTOEND__HOST: '0.0.0.0',
        AUTOEND__ENDPOINT_URL: origin
      })
    },
    secrets: {
      crypto_keys: { file: '/run/openarc-push/crypto_keys' },
      auth_keys: { file: '/run/openarc-push/auth_keys' }
    }
  }
}

function nginx(host) {
  return `server_names_hash_bucket_size 512;
limit_req_zone $binary_remote_addr zone=openarc_handshakes:10m rate=10r/s;
limit_req_zone $binary_remote_addr zone=openarc_messages:10m rate=50r/s;

server {
  listen 443 ssl default_server;
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_reject_handshake on;
  access_log off;
  error_log /dev/null;
  return 421;
}

server {
  listen 443 ssl;
  server_name ${host};
  ssl_protocols TLSv1.2 TLSv1.3;
  ssl_certificate /run/openarc-push/fullchain.pem;
  ssl_certificate_key /run/openarc-push/privkey.pem;
  ssl_session_tickets off;
  access_log off;
  error_log /dev/null;
  limit_req_status 429;
  client_max_body_size 8k;
  client_body_buffer_size 8k;
  client_header_timeout 10s;
  client_body_timeout 10s;
  proxy_http_version 1.1;
  proxy_next_upstream off;
  proxy_hide_header Set-Cookie;
  if ($request_uri != $uri) { return 404; }

  location = / {
    if ($request_method != GET) { return 405; }
    if ($http_upgrade !~* ^websocket$) { return 404; }
    limit_req zone=openarc_handshakes burst=20 nodelay;
    proxy_set_header Host $host;
    proxy_set_header Cookie "";
    proxy_set_header Authorization "";
    proxy_set_header Upgrade websocket;
    proxy_set_header Connection upgrade;
    proxy_read_timeout 600s;
    proxy_pass http://127.0.0.1:8080;
  }

  location ~ ^/wpush/v2/[A-Za-z0-9_-]+$ {
    if ($request_method != POST) { return 405; }
    limit_req zone=openarc_messages burst=100 nodelay;
    proxy_set_header Host $host;
    proxy_set_header Cookie "";
    proxy_set_header Connection "";
    proxy_pass http://127.0.0.1:8082;
  }

  location / { return 404; }
}
`
}

function render(input) {
  validate(input)
  const { relay, origin } = pushConfig({ OPENARC_PUSH_URL: 'wss://' + input.host + '/', OPENARC_PUSH_ORIGIN: 'https://' + input.host })
  return {
    'compose.json': JSON.stringify(compose(input, origin), null, 2) + '\n',
    'openarc-push.conf': nginx(input.host),
    'browser.env': 'OPENARC_PUSH_URL=' + relay + '\nOPENARC_PUSH_ORIGIN=' + origin + '\n'
  }
}

function run(args, json) {
  const check = args[0] === '--check'
  const output = args[check ? 1 : 0]
  if (args.length !== (check ? 2 : 1) || !output || output.startsWith('-')) throw Error('Usage: node deploy/push/render.cjs [--check] DIRECTORY < settings.json')
  let input
  try {
    input = JSON.parse(json)
  } catch {
    throw Error('Expected a JSON object on standard input.')
  }
  const files = render(input)
  const target = resolve(output)
  const root = realpathSync(join(__dirname, '../..'))
  const directory = join(realpathSync(dirname(target)), basename(target))
  if (directory === root || directory.startsWith(root + sep)) throw Error('Choose an output directory outside the source tree.')
  if (!check) mkdirSync(directory, { mode: 0o700 })
  if (!lstatSync(directory).isDirectory() || (check && readdirSync(directory).length !== Object.keys(files).length)) throw Error('Unexpected deployment directory contents.')
  for (const [name, content] of Object.entries(files)) {
    const path = join(directory, name)
    if (!check) writeFileSync(path, content, { flag: 'wx', mode: 0o600 })
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(content) || readFileSync(path, 'utf8') !== content) throw Error('Unexpected deployment file ' + name)
  }
}

if (require.main === module) {
  try {
    if (process.stdin.isTTY) throw Error('Redirect the non-secret JSON settings file to standard input.')
    run(process.argv.slice(2), readFileSync(0, 'utf8'))
    console.log('Web Push configuration verified offline. No service was started.')
  } catch (error) {
    console.error(error.code ? 'Check the output location, directory contents and file access.' : error.message)
    process.exitCode = 1
  }
}

module.exports = { render, run }
