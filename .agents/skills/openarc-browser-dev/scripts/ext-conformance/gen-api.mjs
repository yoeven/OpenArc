// Builds src/shared/chromeApi.json, the description OpenArc's extension preload builds chrome.* from:
//   tree  the object tree real Chrome 152 gives an extension holding every permission (chrome-152-surface.json, from dump-surface.mjs):
//         'f' function, 'e' event, an object for a nested namespace or an enum, anything else a constant
//   page  members only extension pages have (not workers)
//   gate  namespace -> the permission or manifest key Chrome asks for before it exposes the namespace (chrome-types' tags)
//   sigs  'ns.fn' -> parameter kinds from chrome-types, for the synchronous argument check Chrome's bindings do
//   sync  functions that return at once instead of a promise
//         (sigs:) one entry per parameter, comma separated: n number, s string, b boolean, o object, a array, f function, * any; '?' optional
// Usage: node gen-api.mjs [path/to/chrome-types-0.1.468.tgz]
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromeTypes } from './gen.mjs'
const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '../../../../..')
const ts = createRequire(join(repo, 'package.json'))('typescript')
const { declarations, ref } = await chromeTypes(process.argv[2])
const src = ts.createSourceFile('index.d.ts', declarations, ts.ScriptTarget.Latest, true)
const raw = JSON.parse(readFileSync(join(here, 'chrome-152-surface.json'), 'utf8'))

// Members a page has and a worker lacks.
const page = []
const merge = (w, p, path) => {
  if (!p || typeof p !== 'object') return w ?? p
  const out = { ...(w && typeof w === 'object' ? w : {}) }
  for (const [k, v] of Object.entries(p)) {
    if (w?.[k] === undefined) { page.push([...path, k].join('.')); out[k] = v } else out[k] = merge(w[k], v, [...path, k])
  }
  return out
}
const tree = merge(raw.worker, raw.page, [])

const gate = {}
for (const [name, ns] of Object.entries(ref)) {
  if (ns.permission) gate[name] = { permission: ns.permission.split(',')[0] }
  else if (ns.manifest) gate[name] = { manifest: ns.manifest.split(',')[0] }
}
// chrome-types has no tag for it (the rest of the namespace is ChromeOS's); in Chrome 152 its event comes with clipboardRead.
gate.clipboard = { permission: 'clipboardRead' }

// Parameter kinds.
const kinds = {} // 'ns.Type' -> kind chars
const namespaces = []
const visit = (ns, path) => {
  const name = [...path, ns.name.text.replace(/^_/, '')]
  if (ns.body && ts.isModuleDeclaration(ns.body)) return visit(ns.body, name)
  namespaces.push([name.join('.'), ns.body?.statements ?? []])
  for (const st of ns.body?.statements ?? []) if (ts.isModuleDeclaration(st)) visit(st, name)
}
for (const st of src.statements) if (ts.isModuleDeclaration(st) && st.name.text === 'browser') for (const inner of st.body.statements) if (ts.isModuleDeclaration(inner)) visit(inner, [])
const aliases = {}
for (const [ns, statements] of namespaces) {
  for (const st of statements) {
    if (ts.isInterfaceDeclaration(st) || ts.isClassDeclaration(st)) kinds[`${ns}.${st.name.text}`] = 'o'
    else if (ts.isEnumDeclaration(st)) kinds[`${ns}.${st.name.text}`] = 's'
    else if (ts.isTypeAliasDeclaration(st)) aliases[`${ns}.${st.name.text}`] = [ns, st.type]
  }
}
const kindOf = (ns, node, depth = 0) => {
  if (!node || depth > 8) return '*'
  switch (node.kind) {
    case ts.SyntaxKind.NumberKeyword: return 'n'
    case ts.SyntaxKind.StringKeyword: return 's'
    case ts.SyntaxKind.BooleanKeyword: return 'b'
    case ts.SyntaxKind.AnyKeyword: case ts.SyntaxKind.UnknownKeyword: return '*'
    case ts.SyntaxKind.UndefinedKeyword: case ts.SyntaxKind.NullKeyword: case ts.SyntaxKind.VoidKeyword: return '?'
    case ts.SyntaxKind.ObjectKeyword: case ts.SyntaxKind.TypeLiteral: return 'o'
    case ts.SyntaxKind.ArrayType: case ts.SyntaxKind.TupleType: return 'a'
    case ts.SyntaxKind.FunctionType: return 'f'
    case ts.SyntaxKind.ParenthesizedType: return kindOf(ns, node.type, depth + 1)
    case ts.SyntaxKind.LiteralType: return node.literal.kind === ts.SyntaxKind.StringLiteral ? 's' : node.literal.kind === ts.SyntaxKind.NumericLiteral ? 'n' : node.literal.kind === ts.SyntaxKind.NullKeyword ? '?' : 'b'
    case ts.SyntaxKind.UnionType: case ts.SyntaxKind.IntersectionType: return [...new Set(node.types.map((t) => kindOf(ns, t, depth + 1)).join(''))].join('')
    case ts.SyntaxKind.TypeReference: {
      const text = node.typeName.getText()
      if (text === 'Array' || text === 'ReadonlyArray') return 'a'
      if (['ArrayBuffer', 'ImageData', 'Date', 'Blob', 'Window', 'HTMLElement', 'Object', 'Record', 'Partial', 'Promise'].includes(text)) return text === 'Date' ? 'on' : 'o'
      const full = text.includes('.') ? text : `${ns}.${text}`
      if (kinds[full]) return kinds[full]
      if (aliases[full]) return kindOf(aliases[full][0], aliases[full][1], depth + 1)
      return '*'
    }
    default: return '*'
  }
}
const sigs = {}
const asyncNames = new Set()
const declared = new Set()
for (const [ns, statements] of namespaces) {
  for (const st of statements) {
    if (!ts.isFunctionDeclaration(st) || !st.name) continue
    // The promise form: the callback every asynchronous function also takes is added by the preload.
    const isAsync = /Promise</.test(st.type?.getText() ?? '')
    const key = `${ns}.${st.name.text}`
    declared.add(key)
    if (isAsync) asyncNames.add(key)
    const params = st.parameters.filter((p) => !(p.name.getText() === 'callback' && kindOf(ns, p.type) === 'f'))
    const text = params.length === 0 ? '-' : params.map((p) => { let k = kindOf(ns, p.type); const optional = !!p.questionToken || k.includes('?'); k = k.replace(/\?/g, '') || '*'; if (k.includes('*')) k = '*'; return k + (optional ? '?' : '') }).join(',')
    // Overloads (a leading optional parameter is written as two) are alternatives, separated by ';'. The callback form repeats the promise form.
    if (!isAsync && sigs[key] !== undefined) continue
    const known = (sigs[key] ?? '').split(';').filter((x, i, all) => x !== '' || all.length === 1 && sigs[key] !== undefined)
    if (!known.includes(text)) sigs[key] = [...known, text].join(';')
  }
}
// Only for functions in the tree.
const inTree = (key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), tree) === 'f'
for (const key of Object.keys(sigs)) if (!inTree(key)) delete sigs[key]
// Functions that return nothing rather than a promise (tts.stop, ttsEngine.updateVoices).
const sync = [...declared].filter((key) => !asyncNames.has(key) && inTree(key)).sort()
writeFileSync(join(repo, 'src/shared/chromeApi.json'), JSON.stringify({ tree, page, gate, sigs, sync }))
console.log(Object.keys(tree).length, 'namespaces,', page.length, 'page-only members,', Object.keys(gate).length, 'gated namespaces,', Object.keys(sigs).length, 'signatures')
