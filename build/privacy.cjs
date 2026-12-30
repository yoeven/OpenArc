const { execFileSync } = require('node:child_process')
const { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync } = require('node:fs')
const { createRequire } = require('node:module')
const { hostname, userInfo } = require('node:os')
const { isAbsolute, join, sep } = require('node:path')
const { repository } = require('./repository.cjs')
const { checkIcon, isIcon } = require('./icon-privacy.cjs')

const source = join(__dirname, '..')
const generated = new Set(['node_modules', 'out', 'dist', 'release', 'video_samples', 'reference/frames'])
const sensitive = /^(?:\.env(?:\..*)?|\.netrc|\.git-credentials|\.DS_Store|__MACOSX|id_(?:rsa|dsa|ecdsa|ed25519)|.*\.(?:p8|p12|pfx|pem|der|key|pkcs8|pkcs12|ppk|keystore|certSigningRequest|csr|cer|keychain(?:-db)?|jks|kdbx|mobileprovision|provisionprofile))$/i
const profile = /^(?:(?:Cookies|History|Login Data|Web Data)(?:-journal)?|Bookmarks|Local State|Preferences|Visited Links|Local Storage|Session Storage|IndexedDB|state\.json|passwords\.bin.*|pending-import|pending-session-cookies\.bin.*|pre-import-\d{8}-\d{6}.*|last-import-backup\.json.*|openarc-site-appearance.*\.json.*|.*\.csv|.*\.sqlite(?:-shm|-wal)?)$/i
const patterns = [
  ['private key', /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY(?: BLOCK)?-----|PuTTY-User-Key-File-\d+:/],
  ['access token', /\b(?:gh[pousr]_\w{30}|github_pat_\w{30}|npm_[A-Za-z0-9]{36}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|xox[baprs]-[\w-]{24}|GOCSPX-[\w-]{28}|sk-(?:[a-z]+-){0,2}[\w-]{32})|\bhooks\.slack\.com\/services\/T\w+\/B\w+\/\w{20}|\beyJ[\w-]{16,}\.eyJ[\w-]{16,}\.[\w-]{32}/],
  ['literal release credential', /\b(?:GH_TOKEN|GITHUB_(?:RELEASE_)?TOKEN|APPLE_(?:APP_SPECIFIC_PASSWORD|API_KEY)|CSC_(?:INSTALLER_)?(?:KEY_PASSWORD|LINK)|ELECTRON_BUILDER_UPDATE_SIGN_KEY|EVS_PASSWD|_authToken)\b["']?\s{0,16}[:=]\s{0,16}(?!(?:process\.)?env\.)["'\x60]?[\w+./=-]{16}/i],
  ['literal release credential', /\bVAPID[_-]?PRIVATE[_-]?KEY\b["']?\s{0,16}[:=]\s{0,16}["'\x60]?[\w+/=-]{16}/i],
  ['local home path', /\/Users\/[\w.-]+|\/home\/[\w.-]+\/[\w.-]|[A-Za-z]:[\\/]+[Uu]sers[\\/]+[\w.-]+/],
  ['local macOS temporary path', /\/var\/folders\/[\w-]{2}\/[\w-]{10,}\/[TC0]\//]
]

// Look for this Mac's own names without storing them. OPENARC_PRIVACY_TERMS (comma separated) replaces the list when a name is an ordinary word.
function localTerms(root, custom) {
  const read = key => { try { return execFileSync('git', ['config', key], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return '' } }
  const name = custom ? '' : read('user.name')
  // A GitHub noreply address starts with the account number, then the handle.
  const terms = custom ? custom.split(',') : [userInfo().username, hostname().split('.')[0], name, name.split(' ').at(-1), read('user.email').split('@')[0].replace(/^\d+\+/, '')]
  const words = [...new Set(terms.map(term => term.trim()).filter(term => term.length >= 5 && !/^(?:openarc.*|contributors|runner|admin|noreply)$/i.test(term)))]
  // Files are scanned as latin1, so compare UTF-8 bytes.
  const escaped = words.map(word => Buffer.from(word).toString('latin1').replace(/[^\w\s]/g, '\\$&'))
  return words.length ? new RegExp('(?<![\\w-])(?:' + escaped.join('|') + ')(?![\\w-])', 'i') : null
}
const personal = localTerms(source, process.env.OPENARC_PRIVACY_TERMS)

function compiled(name) {
  return /^out\/.+\.(?:[cm]?js|html|css|json)$/i.test(name) && !/\/openarc-notices-[^/]+\.json$/.test(name)
}

const upstream = new Set(['castlabs/electron-releases', 'chromium/chromium', 'mozilla-services/autopush-rs', 'hagezi/dns-blocklists', 'hopding/pdf-lib'])

function checkAccounts(text, name) {
  if (text.includes('@')) {
    for (const [address, domain] of text.matchAll(/[a-z0-9_+.-]{1,64}@((?:[a-z0-9-]+\.)+[a-z]{2,63})\b/gi)) {
      if (/^\d+\.\d+\.\d+\.patch$/.test(domain) || /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i.test(domain)) continue
      // The bundled extension library embeds a public licensing contact in its error message.
      const license = 'Contact ' + address + ' if you wish to reinstate your license.'
      if (name === 'out/main/index.js' && text.includes(license) && readFileSync(require.resolve('electron-chrome-extensions'), 'utf8').includes(license)) continue
      throw new Error('Use a reserved example email address in ' + JSON.stringify(name) + ' before distribution')
    }
  }
  const target = repository(process.env.OPENARC_RELEASE_REPOSITORY)
  const allowed = target && (target.owner + '/' + target.repo).toLowerCase()
  for (const [, owner, repo] of text.matchAll(/(?<![\w.-])(?:(?:www\.)?github\.com|raw\.githubusercontent\.com)\/([\w-]+)(?:\/([\w.-]+))?/gi)) {
    const project = (owner + '/' + (repo || '')).toLowerCase()
    if (owner.toLowerCase() === 'search' || project === allowed || upstream.has(project)) continue
    // Documentation cites other projects and browser tests use synthetic navigation targets.
    if (repo && /\.md$/.test(name) && !/^(?:open-?arc|arc-browser)$/i.test(repo)) continue
    if (name.startsWith('.agents/') && (project === 'example/browser' || project === 'org/project')) continue
    throw new Error('Remove personal GitHub link from ' + JSON.stringify(name) + ' or configure OPENARC_RELEASE_REPOSITORY')
  }
}

function withoutTarget(text) {
  const target = repository(process.env.OPENARC_RELEASE_REPOSITORY)
  return target ? text.replaceAll('https://github.com/' + target.owner + '/' + target.repo, '') : text
}

// The install command has to name the repository that hosts the releases. Allow that one address in the two files that need it.
const installer = join(source, 'scripts/install.sh')
const download = existsSync(installer) && readFileSync(installer, 'utf8').match(/^project=https:\/\/github\.com\/([\w-]+\/[\w.-]+)$/m)?.[1]

function withoutInstaller(text, name) {
  if (!download || !['README.md', 'scripts/install.sh'].includes(name)) return text
  return text.replaceAll('project=https://github.com/' + download + '\n', '')
    .replaceAll('https://raw.githubusercontent.com/' + download + '/main/scripts/install.sh', '')
}

function checkText(text, name) {
  text = withoutInstaller(text, name)
  // A signed bundle names its signer, licenses name their authors and compiled links name the release repository.
  if (personal && !/^(?:Contents|build\/licenses)\//.test(name) && personal.test(compiled(name) ? withoutTarget(text) : text)) {
    throw new Error('Remove a name from this Mac or its Git identity from ' + JSON.stringify(name) + '. For an ordinary word, set OPENARC_PRIVACY_TERMS to the names to check instead')
  }
  if (compiled(name) && (/\bOA_CHROME_NOTIFICATIONS\b|--chrome-receiver=|\bchrome-receiver\.mjs\b/.test(text) ||
      (text.includes('--headless=new') && text.includes('--remote-debugging-pipe')))) {
    throw new Error('Remove the browser test launcher from ' + JSON.stringify(name))
  }
  if (compiled(name) || /^(?:src\/|\.agents\/|\.github\/|deploy\/|docs\/|scripts\/|native\/|patches\/|(?:resources|Contents\/Resources)\/(?:OpenArc\.sdef$|site-preferences\/)|reference\/|build\/(?!licenses\/)|[^/]+\.(?:md|txt|json|ts|yml)$)/.test(name)) checkAccounts(text, name)
  if (/\bmeet\.google\.com\/(?!abc-defg-hij\b)[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i.test(text)) {
    throw new Error('Remove private meeting link from ' + JSON.stringify(name) + ' before distribution')
  }
  if (text.includes('kty') && /\bkty["']?\s*:\s*["'\x60](?:EC|RSA|OKP)["'\x60]/.test(text) && /\bd["']?\s*:\s*["'\x60][\w-]{32}/.test(text)) {
    throw new Error('Remove private signing key from ' + JSON.stringify(name) + ' before distribution')
  }
  for (const [reason, pattern] of patterns) {
    if (pattern.test(text)) throw new Error('Remove ' + reason + ' from ' + JSON.stringify(name) + ' before distribution')
  }
}

function checkData(data, name) {
  if (isIcon(name)) checkIcon(data, name)
  if (name === 'package.json') {
    let manifest
    try {
      manifest = JSON.parse(data)
    } catch {
      throw new Error('Invalid package.json in privacy check')
    }
    const personal = ['homepage', 'repository', 'bugs', 'contributors', 'maintainers', 'funding', 'publisher']
    if (manifest?.author?.name !== 'OpenArc contributors' || Object.keys(manifest.author).length !== 1 || personal.some(key => Object.hasOwn(manifest, key))) {
      throw new Error('Keep package.json anonymous and use OPENARC_RELEASE_REPOSITORY for public links')
    }
  }
  const text = data.toString('latin1')
  checkText(text, name)
  // UTF-16 strings in binary assets can start on either byte and use either endian order.
  if (text.includes('\0')) {
    for (const [run] of text.matchAll(/[\t\r\n -~](?:\0[\t\r\n -~]){15,}/g)) checkText(run.replaceAll('\0', ''), name)
  }
}

function checkBytes(path, name, size) {
  // Read the framework in blocks. Overlap covers signatures split between reads.
  const step = 1024 * 1024
  if (size <= step || name === 'package.json' || isIcon(name)) return checkData(readFileSync(path), name)
  const bytes = Buffer.allocUnsafe(step + 4096)
  const fd = openSync(path, 'r')
  try {
    for (let offset = 0; offset < size; offset += step) {
      const length = Math.min(bytes.length, size - offset)
      if (readSync(fd, bytes, 0, length, offset) !== length) throw new Error('Incomplete privacy scan of ' + JSON.stringify(name))
      checkData(bytes.subarray(0, length), name)
    }
  } finally {
    closeSync(fd)
  }
}

function checkName(name, packaged) {
  checkData(Buffer.from(name), 'a file name')
  if (packaged && /(?:^|\/)chrome-receiver\.mjs$/i.test(name)) {
    throw new Error('Remove the browser test launcher from ' + JSON.stringify(name))
  }
  for (const part of name.split('/')) {
    if (part === '..' || part === '.git' || profile.test(part) || (sensitive.test(part) && (packaged || part !== '.env.example'))) {
      throw new Error('Remove sensitive file ' + JSON.stringify(name) + ' before distribution')
    }
  }
}

function checkFile(root, name, packaged, files) {
  if (!packaged && generated.has(name)) return
  checkName(name, packaged)
  const path = join(root, name)
  const stat = lstatSync(path)
  if (!realpathSync(path).startsWith(root + sep)) throw new Error('File outside distribution root at ' + JSON.stringify(name))
  if (stat.isSymbolicLink() && packaged && !isAbsolute(readlinkSync(path))) return
  if (stat.isDirectory()) {
    for (const child of readdirSync(path)) checkFile(root, name + '/' + child, packaged, files)
    return
  }
  if (!stat.isFile()) throw new Error('Unexpected file type at ' + JSON.stringify(name))
  checkBytes(path, name.replace(/^Contents\/Resources\/app\.asar\.unpacked\//, ''), stat.size)
  files?.push(name)
  if (name.endsWith('.asar')) {
    // ASAR bytes are uncompressed. Also inspect entry names, including empty and unpacked files.
    const builder = createRequire(createRequire(require.resolve('electron-builder')).resolve('app-builder-lib'))
    const asar = builder('@electron/asar')
    asar.uncache(path)
    try {
      for (const entry of asar.listPackage(path)) {
        checkName(name + entry, true)
        const file = entry.replace(/^\//, '')
        if (name !== 'Contents/Resources/app.asar' || (!compiled(file) && !isIcon(file))) continue
        const info = asar.statFile(path, file, false)
        if (info.link || info.files) throw new Error('Expected a regular compiled file at ' + JSON.stringify(file))
        // Unpacked preloads are scanned separately on disk after checking their paths.
        if (!info.unpacked) checkData(asar.extractFile(path, file), file)
      }
      if (name === 'Contents/Resources/app.asar') {
        const info = asar.statFile(path, 'package.json', false)
        if (info.link || info.unpacked) throw new Error('Expected a packed package.json')
        checkData(asar.extractFile(path, 'package.json'), 'package.json')
      }
    } finally {
      asar.uncache(path)
    }
  }
}

function checkApp(path) {
  const root = realpathSync(path)
  const archive = join(root, 'Contents/Resources/app.asar')
  if (!existsSync(archive) || !lstatSync(archive).isFile()) throw new Error('Missing packaged app.asar')
  for (const name of readdirSync(root)) checkFile(root, name, true)
}

function checkSource(path = source) {
  const root = realpathSync(path)
  const files = []
  if (!existsSync(join(root, '.git'))) {
    // A source archive has no index and cannot rely on .gitignore for protection.
    for (const name of readdirSync(root)) checkFile(root, name, false, files)
    return files
  }
  const git = (...args) => execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] })
  const names = (...args) => git(...args).toString().split('\0').filter(Boolean)
  const deleted = new Set(names('ls-files', '-z', '--deleted'))
  for (const name of names('ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate')) {
    if (!deleted.has(name)) checkFile(root, name, false, files)
  }
  // A staged secret can be absent from the working copy.
  for (const name of names('diff', '--cached', '--name-only', '-z', '--diff-filter=ACMRT')) {
    checkName(name, false)
    checkData(git('cat-file', 'blob', ':' + name), name)
  }
  return files
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2)
    if (args.length > 1 || args[0]?.startsWith('-')) throw new Error('Usage: node build/privacy.cjs [path/to/OpenArc.app]')
    checkSource()
    if (args.length) checkApp(args[0])
    console.log('Offline privacy checks passed for source' + (args.length ? ' and packaged app' : ''))
  } catch (error) {
    console.error(error.code || error.status ? 'Privacy check could not inspect all files. Check Git, paths and read access.' : error.message)
    process.exitCode = 1
  }
}

module.exports = { checkSource, checkApp, checkData }
