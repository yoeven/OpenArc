const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const ts = require('typescript')

const source = readFileSync(resolve(__dirname, '../../../../src/shared/cookiePatterns.ts'), 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 } }).outputText
const api = {}
new Function('exports', 'require', code)(api, require)
const { cookiePattern, cookiePatternMatches } = api

for (const [raw, canonical] of [
  ['EXAMPLE.com.', 'example.com'],
  ['HTTP://LOCALHOST:080/', 'http://localhost:80'],
  ['https://Example.com:443/', 'https://example.com:443'],
  ['127.0.0.1:65535', '127.0.0.1:65535'],
  ['[::1]', '[::1]'],
  ['https://[2001:0DB8:0:0::1]:443', 'https://[2001:db8::1]:443'],
  ['[*.]BÜCHER。test/', '[*.]xn--bcher-kva.test'],
  ['https://[*.]Tenant.GitHub.io.:8443/', 'https://[*.]tenant.github.io:8443']
]) {
  assert.equal(cookiePattern(raw), canonical, raw)
  assert.equal(cookiePattern(canonical), canonical, 'Round trip ' + raw)
}

for (const raw of [
  null, undefined, 0, {}, '', '/', 'http://', '//example.com', 'ftp://example.com', 'file:///example.com', 'openarc://settings',
  '*', '*://*', '[*.]', '*.example.com', 'a.*.example.com', '[*.]com', '[*.]co.uk', '[*.]github.io', 'https://[*.]github.io.:443',
  '[*.]localhost', '[*.]127.0.0.1', '[*.][::1]', '[*.]127.1', '127.1', '0177.0.0.1', '0x7f000001', '2130706433', '256.0.0.1', '::1', '[::g]',
  'example.com:', 'example.com:0', 'example.com:65536', 'example.com:-1', 'example.com:+80', 'example.com:*',
  ' example.com', 'example.com ', 'example.com\n', 'exam\tple.com', 'exam\u200bple.com', 'example..com', '.example.com', 'example.com..',
  'example.com/path', 'example.com//', 'https://example.com/.', 'https://example.com/path/..', 'example.com?', 'example.com/#',
  'example.com?foo', 'example.com#bar', 'example.com\\other.test', 'example%2ecom', 'user@example.com', 'https://@example.com',
  'https://one.test:443@example.com', '-example.com', 'example-.com', 'ex_ample.com', 'x'.repeat(64) + '.com', ('x'.repeat(63) + '.').repeat(4) + 'com'
]) {
  assert.equal(cookiePattern(raw), null, String(raw))
  assert.equal(cookiePatternMatches(raw, new URL('https://example.com')), false, String(raw))
}

for (const [pattern, accepted, rejected] of [
  ['example.com', ['http://example.com:8080', 'https://example.com./a?b#c'], ['https://sub.example.com', 'https://example.com@other.test', 'ftp://example.com', 'blob:https://example.com/id']],
  ['https://example.com', ['https://example.com', 'https://example.com:8443'], ['http://example.com', 'http://example.com:443']],
  ['https://example.com:443', ['https://example.com', 'https://example.com:443'], ['http://example.com:443', 'https://example.com:8443']],
  ['localhost:80', ['http://localhost', 'https://localhost:80'], ['https://localhost', 'http://localhost:8080']],
  ['[::1]:8080', ['http://[0:0:0:0:0:0:0:1]:8080'], ['http://[::1]', 'http://[::2]:8080']],
  ['127.0.0.1', ['http://127.0.0.1:8080'], ['http://127.0.0.2']],
  ['[*.]example.com', ['http://example.com', 'https://a.b.example.com:3030'], ['https://badexample.com', 'https://example.com.evil.test', 'https://a..example.com']],
  ['https://[*.]tenant.github.io:443', ['https://tenant.github.io', 'https://app.tenant.github.io'], ['https://github.io', 'https://other.github.io', 'https://tenant.github.io:8443', 'http://tenant.github.io:443']],
  ['[*.]bücher.test', ['https://xn--bcher-kva.test', 'http://sub.bücher.test'], ['https://bucher.test']]
]) {
  for (const url of accepted) assert.equal(cookiePatternMatches(pattern, new URL(url)), true, pattern + ' should match ' + url)
  for (const url of rejected) assert.equal(cookiePatternMatches(pattern, new URL(url)), false, pattern + ' should exclude ' + url)
}

console.log('Passed cookie exception normalization, public and private suffix, origin, IP address and port checks')
