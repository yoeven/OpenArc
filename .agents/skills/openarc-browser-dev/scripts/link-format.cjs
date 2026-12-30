// node .agents/skills/openarc-browser-dev/scripts/link-format.cjs
// Run the actual copy and toast methods without a native clipboard, Share sheet or browser process.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const ts = require('typescript')
const state = { tabs: {}, windows: { 1: { profileId: 'test' } } }
const copied = []
let sequence = 0
const clipboard = { writeText: async text => { copied.push(text) } }
const mocks = {
  electron: { app: { on() {} }, clipboard },
  './store': { store: { state, onChange() {} }, uid: () => String(++sequence) }
}
function load(name) {
  const source = readFileSync('src/main/' + name + '.ts', 'utf8')
  const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } }).outputText
  const target = {}
  Function('exports', 'require', code)(target, path => path.startsWith('node:') ? require(path) : mocks[path] ?? {})
  mocks['./' + name] = target
  return target
}
mocks['@shared/urls'] = load('../shared/urls')
const { pageLink, linkAddress, markdownLink, highlightLink } = load('linkCopy')
const { BrowserWindowController } = load('windows')
const { tabs } = load('tabs')
const { addressText, compactUrl, displayUrl, encodeInput, isLikelyUrl, normalizeInput } = mocks['@shared/urls']
const address = 'https://example.test/area%2Fplace?q=a%20b&k=1#view'
const credentials = 'https://someone:p%40ssword@example.test/area%2Fplace?q=a%20b&k=1#view'
assert.equal(pageLink(credentials), address)
assert.equal(pageLink('view-source:' + credentials), 'view-source:' + address)
assert.equal(pageLink(address + '@section'), address + '@section')
assert.equal(pageLink('https://例え.テスト/é@z'), 'https://例え.テスト/é@z')
assert.equal(addressText('about:blank'), '')
assert.equal(addressText(credentials), address)
assert.equal(addressText('https://someone@example.test/'), 'https://example.test/')
assert.equal(addressText('https://someone@example.test/', 'dev'), 'https://example.test')
assert.equal(addressText('https://someone@www.example.test/', 'suggestion'), 'example.test')
assert.equal(addressText('http://:word@[::1]:3000/a@b/?q=x@y#z@w/', 'dev'), 'http://[::1]:3000/a@b/?q=x@y#z@w/')
assert.equal(addressText('https://abc@def:xyz@www.example.test/path@name/', 'suggestion'), 'example.test/path@name/')
assert.equal(addressText('https://a:b@例え.テスト:443/é@z/../%2F?next=@#@'), 'https://例え.テスト:443/é@z/../%2F?next=@#@')
assert.equal(addressText('view-source:' + credentials), 'view-source:' + address)
assert.equal(compactUrl('view-source:' + credentials), 'view-source:' + address)
assert.equal(displayUrl('view-source:' + credentials), 'view-source:' + address)
assert.equal(normalizeInput(credentials, 'google'), credentials)
for (const raw of ['https://host.test/a:b@path/', 'https://host.test?u=a:b@host/', 'https://host.test#foo@example.test/', 'https://host.test\\user@path', 'file:///tmp/a@b', 'data:text/plain,a:b@host', 'mailto:name@example.test']) {
  assert.equal(addressText(raw), raw)
  assert.equal(addressText(raw, 'dev'), raw)
}
assert.equal(linkAddress('mailto:a+alias%40example.test?subject=Hello&body=private'), 'a+alias@example.test')
assert.equal(linkAddress('mailto:a%ZZ@example.test?body=private'), 'a%ZZ@example.test')
assert.equal(linkAddress('mailto:abc%0D%0A@example.test'), 'abc@example.test')
assert.equal(linkAddress(address), address)
assert.equal(markdownLink('Page', address), '[Page](' + address + ')')
assert.equal(markdownLink('a\\[b]*\n_c_ <tag> &amp;', 'https://example.test/a)/(?q=1&amp;x=2'),
  '[a\\\\\\[b\\]\\* \\_c\\_ \\<tag\\> \\&amp;](https://example.test/a\\)/\\(?q=1&amp;amp;x=2)')
assert.equal(markdownLink('🌎', 'file:///tmp/a b'), '[🌎](file:///tmp/a%20b)')
assert.equal(highlightLink(credentials + ':~:text=old&test=ok&text=legacy', '  一  a-b,& / ', 'quote'),
  address + ':~:test=ok&text=%E4%B8%80%20a%2Db%2C%26%20%2F')
assert.equal(highlightLink('https://example.test/:~:text=test', '\ud835', 'highlight'), 'https://example.test/:~:text=test#:~:text=%EF%BF%BD')
assert.equal(highlightLink(address, '1 2 3 4 5 6 7 8 9', 'highlight'), address + ':~:text=1%202%203%204,6%207%208%209')
assert.equal(highlightLink(address, '1 2 3 4 5 6 7 8 9 10 11 12 13', 'quote'), address + ':~:text=1%202%203%204%205,9%2010%2011%2012%2013')
const long = 'https://example.test/?s=' + 'a'.repeat(64000) + '%28%E2%9C%93#fragment'
assert.equal(markdownLink('Docs', long), '[Docs](' + long + ')')
assert.equal(normalizeInput('file:///a b/%23.html', 'google'), 'file:///a%20b/%23.html')
assert.equal(normalizeInput('/a b/#.html', 'google'), 'file:///a%20b/%23.html')
assert.equal(normalizeInput('[0:0:0:0:0:0:0:1]:8000', 'google'), 'http://[0:0:0:0:0:0:0:1]:8000')
assert.equal(normalizeInput('[::ffff:192.0.2.1]/', 'google'), 'https://[::ffff:192.0.2.1]/')
assert.equal(isLikelyUrl('[bad address]'), false)
assert.equal(isLikelyUrl('how to use example.com/a path'), false)
const typed = {
  'homeassistant.local:8123': 'http', 'printer.local': 'http', 'nas.lan': 'http', 'nas.lan./files': 'http', 'pi.home.arpa': 'http', 'router.home': 'http', 'box.localdomain': 'http', 'wiki.internal/a': 'http',
  'example.com:8080': 'http', 'example.com:80': 'http', '[fd00::5]:8123': 'http', '192.168.1.1': 'http', 'dev.localhost:3000': 'http', 'nas．lan': 'http',
  'example.com:443': 'https', 'nas.lan:443': 'https', '192.168.1.1:443': 'https', 'localhost:443': 'https', '[::1]:443': 'https',
  'example.com': 'https', 'example.com/a:8080': 'https', 'example.com?next=nas.lan': 'https', 'local.example.com': 'https', 'mylan.com': 'https',
  'nas:5000': 'http', 'router:8080': 'http', 'raspberrypi:8080/admin': 'http', 'my_app:3000': 'http', '3dprinter:5000': 'http',
  'node.js/api': 'https', 'node.js:80': 'http', 'readme.md': 'https', 'script.py': 'https',
  'foo_bar.example.com': 'https', '_dmarc.example.com': 'https', 'i❤.ws': 'https', 'i❤️.ws/a': 'https',
  'user:pass@example.com/path': 'https', 'user:p@ss:w@example.com:8080': 'http', ':token@example.com': 'https', 'user:pass@nas': 'http', 'user:pass@[::1]:3000/a b': 'http', 'user:pass@localhost': 'http', 'me@example.com:pass@nas/a': 'http'
}
for (const [text, scheme] of Object.entries(typed)) {
  const url = normalizeInput(text, 'google')
  assert.equal(url, scheme + '://' + text)
  assert.ok(URL.canParse(url), text)
}
for (const text of [
  'node.js', 'Next.js', 'package.json', 'file.txt', 'my_module.run', 'my_obj.method', '16:9', '12:30', 'site:example.com', 'nas', 'nas:', 'nas:port', 'name@example.com', 'git@example.com:org/repo',
  'localhost:80800', 'example.com:99999', 'nas:99999', '256.1.1.1', 'data:foo, bar baz', 'data: foo', "javascript:alert('a@b.test')", 'note:me@example.com is the address'
]) assert.equal(normalizeInput(text, 'google'), 'https://www.google.com/search?q=' + encodeInput(text))
for (const text of ['ftp://user:pass@example.com/a', 'wss://user:pass@example.com', 'postgres://user:pass@db.test:5432/app', 'data:text/html,<b>a b</b>', 'data:,a b', 'data:text/html; charset=utf-8,a b', 'tel:911', 'mailto:name@example.com']) assert.equal(normalizeInput(text, 'google'), text)
// An address that cannot be opened still must not send its password to a search engine.
for (const text of ['user:pass@example.com:99999', 'user:pass@256.1.1.1', 'user:pa\\ss@example.com']) assert.ok(!normalizeInput(text, 'google').includes('search'))
for (const before of ['🌠', '\ud83c', '\udf0d', 'ñ', 'é', '例', '#', '%']) {
  for (const after of ['\udf0d', '\ud83c', '🌎', '!', '中']) {
    const term = before + after
    assert.equal(encodeInput(term), encodeURIComponent(term.toWellFormed()))
  }
}

if (process.platform === 'darwin') {
  // Round-trip through a real Markdown consumer. Backslash-escaped ampersands still became entities here.
  const labels = ['Trial', 'A \\[B] here', 'A & B <img>', '*a* _b_ [c](d)', '🌠 卜 # 子', 'other \\](x) ![img](y)', 'a ~b~ **c** 1&copy;2']
  const paths = ['/', '/wiki/Foo_(bar)', '/chapters)/12', '/a(%2Fb?x=2&y=4#fragment', '/?key=100&amp;test=1', '/#%E2%A5%BA']
  const cases = labels.flatMap(label => paths.map(path => {
    const url = 'https://xn--bcher-kva.example' + path
    return [label, url, markdownLink(label, url)]
  }))
  const swift = [
    'import Foundation',
    'let cases = try JSONDecoder().decode([[String]].self, from: FileHandle.standardInput.readDataToEndOfFile())',
    'for row in cases {',
    '  let text = try AttributedString(markdown: row[2])',
    '  guard String(text.characters) == row[0], text.runs.allSatisfy({ $0.link?.absoluteString == row[1] }) else {',
    '    print(row[2])',
    '    exit(1)',
    '  }',
    '}'
  ].join('\n')
  require('node:child_process').execFileSync('swift', ['-e', swift], { input: JSON.stringify(cases), timeout: 30000 })
}

const events = []
const sender = {}
const view = { webContents: sender, getVisible: () => true, getBounds: () => ({}), setBounds() {} }
const hud = { view, attached: true, ready: true }
const win = Object.assign(Object.create(BrowserWindowController.prototype), {
  id: 1, kind: 'main', win: { isDestroyed: () => false, contentView: { children: [view] } },
  huds: new Map([['toast', hud]]), hudSend(_name, _event, value) { events.push(value) },
  focusedTabId: () => 'other', focusedPaneRect: () => ({ x: 4, y: 5, width: 900 })
})
const after = () => new Promise(resolve => setImmediate(resolve))
async function exercise() {
  const tab = state.tabs.target = { id: 'target', title: credentials, windowScope: null, url: credentials }
  tabs.copyUrl('target', true, win)
  await after()
  assert.equal(copied[0], '[' + address + '](' + address + ')')
  const first = events[0].shareId
  tab.url = 'https://example.test/next'
  assert.equal(win.copiedLink(first, sender), address)
  assert.equal(win.copiedLink(first, {}), undefined)
  state.windows[1].profileId = 'second'
  assert.equal(win.copiedLink(first, sender), undefined)
  state.windows[1].profileId = 'test'
  tab.windowScope = 2
  tabs.copyUrl('target', false, win)
  await after()
  assert.equal(copied.length, 1)
  tab.windowScope = null
  let late
  clipboard.writeText = () => new Promise(resolve => { late = resolve })
  tabs.copyUrl('target', false, win)
  assert.equal(events.length, 1)
  tab.url = long
  clipboard.writeText = async text => { copied.push(text) }
  tabs.copyUrl('target', false, win)
  await after()
  late()
  await after()
  assert.equal(events.length, 2)
  assert.equal(win.copiedLink(first, sender), undefined)
  assert.equal(win.copiedLink(events[1].shareId, sender), long)
  clipboard.writeText = async () => { throw Error('Denied') }
  tabs.copyUrl('target', false, win)
  await after()
  assert.equal(events[2].message, 'Couldn’t copy to clipboard')
  assert.equal(events[2].shareId, undefined)
  assert.equal(win.copiedLink(events[1].shareId, sender), undefined)
  clipboard.writeText = () => new Promise(resolve => { late = resolve })
  tabs.copyUrl('target', false, win)
  state.windows[1].profileId = 'another-profile'
  late()
  await after()
  assert.equal(events.length, 3)
  console.log('Link formatting, background tab share snapshots, profile scope and clipboard outcomes passed')
}
exercise().catch(error => {
  console.error(error)
  process.exitCode = 1
}).finally(() => clearTimeout(hud.timer))
