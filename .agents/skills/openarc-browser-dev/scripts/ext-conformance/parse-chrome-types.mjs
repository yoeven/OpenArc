// Parses chrome-types' d.ts into ref.json: { [namespace]: { tags, functions: {name: {tags, params}}, events: {name: tags}, properties: {name: tags}, types: [..] } }
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync } from 'node:fs'
const require = createRequire(new URL("../../../../../package.json", import.meta.url))
const ts = require('typescript')
const file = process.argv[2]
const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
const tagsOf = (node) => { const out = {}; for (const t of ts.getJSDocTags(node)) { const name = t.tagName.text; const c = typeof t.comment === 'string' ? t.comment : (t.comment || []).map((p) => p.text).join(''); (out[name] ??= []).push(c.trim().slice(0, 120)) } return out }
const ref = {}
const visitNs = (ns, path) => {
  const name = [...path, ns.name.text].join('.')
  let body = ns.body
  if (body && ts.isModuleDeclaration(body)) return visitNs(body, [...path, ns.name.text])
  const entry = (ref[name] ??= { tags: tagsOf(ns), functions: {}, events: {}, properties: {}, types: [] })
  for (const st of body?.statements ?? []) {
    if (ts.isModuleDeclaration(st)) visitNs(st, [...path, ns.name.text])
    else if (ts.isFunctionDeclaration(st) && st.name) { const f = (entry.functions[st.name.text] ??= { tags: tagsOf(st), overloads: [] }); f.overloads.push(st.parameters.map((p) => p.name.getText() + (p.questionToken ? '?' : ''))) }
    else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) { const type = d.type?.getText() ?? ''; const tags = tagsOf(st); if (/events\.Event<|Event</.test(type)) entry.events[d.name.getText()] = tags; else entry.properties[d.name.getText()] = { tags, type: type.slice(0, 80) } }
    else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st) || ts.isClassDeclaration(st)) entry.types.push(st.name.text)
  }
}
for (const st of src.statements) if (ts.isModuleDeclaration(st) && (st.name.text === 'chrome' || st.name.text === 'browser')) { for (const inner of st.body.statements) if (ts.isModuleDeclaration(inner)) visitNs(inner, []) }
writeFileSync(process.argv[3], JSON.stringify(ref))
const names = Object.keys(ref)
console.log(names.length, 'namespaces;', names.reduce((n, k) => n + Object.keys(ref[k].functions).length, 0), 'functions;', names.reduce((n, k) => n + Object.keys(ref[k].events).length, 0), 'events')
