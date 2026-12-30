// Builds ext/ref.json (every chrome.* namespace, function, event and property Chrome documents for MV3) and ext/manifest.json
// (asks for every permission) from Chromium's generated typings.
// Usage: node gen.mjs [path/to/chrome-types-0.1.468.tgz]
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const SOURCE = 'https://registry.npmjs.org/chrome-types/-/chrome-types-0.1.468.tgz'
const SHA512 = 'kTyXPoXznoP9lJBPgwJ4FhvQC3v9LPRV4L/DpaNmthIuaJhhrU8RYgHNocadnG1gAMIELj+I/IXJ9X6ZWuUlCQ=='

async function download() {
  const response = await fetch(SOURCE, { signal: AbortSignal.timeout(30000) })
  if (!response.ok) throw Error(`Failed to download chrome-types (HTTP ${response.status})`)
  return Buffer.from(await response.arrayBuffer())
}

// Both generators derive the permission tags and signatures from the same verified archive.
export async function chromeTypes(path) {
  const archive = path ? readFileSync(path) : await download()
  if (createHash('sha512').update(archive).digest('base64') !== SHA512) throw Error('Unexpected chrome-types archive. Check the pinned version and integrity in gen.mjs.')
  const declarations = execFileSync('tar', ['-xOzf', '-', 'package/index.d.ts'], { input: archive, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 })
  const work = mkdtempSync(join(tmpdir(), 'oa-chrome-types-'))
  try {
    writeFileSync(join(work, 'index.d.ts'), declarations)
    execFileSync(process.execPath, [join(here, 'parse-chrome-types.mjs'), 'index.d.ts', 'ref-mv3.json'], { cwd: work, stdio: 'inherit' })
    const full = JSON.parse(readFileSync(join(work, 'ref-mv3.json'), 'utf8'))
    return { declarations, ...reference(full) }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

// Not real namespaces (manifest keys documented as pages) or not reachable from an ordinary extension on macOS.
const PSEUDO = ['chrome_url_overrides', 'contentScripts', 'crossOriginIsolation', 'events', 'extensionTypes', 'fileHandlers', 'incognito', 'oauth2', 'protocolHandlers', 'sharedModule', 'types', 'webAccessibleResources', 'mimeHandler']
function reference(full) {
  const ref = {}
  const permissions = new Set(['tabs', 'activeTab', 'background', 'clipboardRead', 'clipboardWrite', 'favicon', 'geolocation', 'nativeMessaging', 'unlimitedStorage', 'webRequestBlocking', 'webRequestAuthProvider', 'declarativeNetRequestFeedback', 'downloads.open', 'downloads.ui', 'downloads.shelf', 'system.cpu', 'system.memory', 'system.storage', 'system.display'])
  for (const [name, ns] of Object.entries(full)) {
    if (PSEUDO.includes(name)) continue
    const platforms = ns.tags['chrome-platform'] ?? []
    const skip = platforms.length === 1 && platforms[0] === 'chromeos' ? 'ChromeOS only' : ns.tags['chrome-channel'] ? 'dev channel only' : name.startsWith('devtools.') ? 'DevTools pages only' : null
    const tag = (t) => ({ ...(t.deprecated ? { deprecated: true } : {}), ...(t.since ? { since: t.since[0] } : {}), ...(t['chrome-platform'] ? { platform: t['chrome-platform'][0] } : {}), ...(t['chrome-max-manifest'] ? { maxManifest: t['chrome-max-manifest'][0] } : {}) })
    ref[name.replace(/^_/, '')] = {
      ...(skip ? { skip } : {}),
      permission: (ns.tags['chrome-permission'] ?? []).join(',') || undefined,
      manifest: (ns.tags['chrome-manifest'] ?? []).join(',') || undefined,
      functions: Object.fromEntries(Object.entries(ns.functions).map(([k, v]) => [k, tag(v.tags)])),
      events: Object.fromEntries(Object.entries(ns.events).map(([k, v]) => [k, tag(v)])),
      properties: Object.fromEntries(Object.entries(ns.properties).map(([k, v]) => [k, tag(v.tags)]))
    }
    if (!skip) for (const p of ns.tags['chrome-permission'] ?? []) permissions.add(p)
  }
  return { ref, permissions }
}

// A fixed key gives the same id in Chrome and OpenArc: ejidapkgigbacobnbihiaegifkojmedb (the private half was thrown away; nothing is ever signed with it).
const fixtureManifest = (permissions) => ({
  key: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAm+nUWP+zJkkMhz05kYz+hY06iUt/RPI+hay7nDNqNNW2oBH/1VCZIgA/cau4icDeuL6jRUE+ZdL5I7SPCsWFe6KutXN7ie4lR4Hka8vHO88DGTuPfU+Z7MbTgFWT1fBQ0k15TnSd+a/n5RZnuWHrLGstCugLNipFn6ozjeN6+/t9B8Y/EV7FUxrZSfcDxK5v7jx8MDxggdAQyOXuhdopTBk+cVnmwausmIDqI98z8yWw1QHB2+ARqPXv+1AURiLOO7oQnBV5/1g2Ao0YUE+oRnoTeSgTA9agLuB4pEwv5mudCAOfV8AdQdbAp2TfAjCR1XZaACKK9dJn8LkSeVbrOwIDAQAB',
  manifest_version: 3,
  name: '__MSG_name__',
  description: 'Calls every Chrome extension API and reports what OpenArc answers.',
  version: '1.0',
  default_locale: 'en',
  minimum_chrome_version: '120',
  background: { service_worker: 'sw.js' },
  action: { default_title: 'Conformance', default_popup: 'page.html?popup' },
  options_ui: { page: 'page.html?options', open_in_tab: true },
  side_panel: { default_path: 'page.html?panel' },
  devtools_page: 'page.html?devtools',
  omnibox: { keyword: 'conf' },
  commands: { 'conf-command': { suggested_key: { default: 'Alt+Shift+9', mac: 'Alt+Shift+9' }, description: 'Conformance command' }, _execute_action: { suggested_key: { default: 'Alt+Shift+8' } } },
  content_scripts: [
    { matches: ['http://127.0.0.1/*'], js: ['content.js'], css: ['content.css'], run_at: 'document_start', all_frames: true },
    { matches: ['http://127.0.0.1/*'], js: ['content-main.js'], run_at: 'document_start', world: 'MAIN' }
  ],
  web_accessible_resources: [{ resources: ['war.txt', 'frame.html', 'frame.js'], matches: ['<all_urls>'] }],
  declarative_net_request: { rule_resources: [{ id: 'static1', enabled: true, path: 'rules.json' }] },
  externally_connectable: { matches: ['http://127.0.0.1/*'] },
  permissions: [...permissions].sort(),
  host_permissions: ['<all_urls>'],
  optional_host_permissions: [],
  icons: { 16: 'icon.png', 48: 'icon.png', 128: 'icon.png' }
})

if (import.meta.main) {
  const { ref, permissions } = await chromeTypes(process.argv[2])
  const manifest = fixtureManifest(permissions)
  writeFileSync(join(here, 'ext/ref.json'), JSON.stringify(ref))
  writeFileSync(join(here, 'ext/manifest.json'), JSON.stringify(manifest, null, 2))
  console.log(Object.keys(ref).length, 'namespaces,', manifest.permissions.length, 'permissions')
}
