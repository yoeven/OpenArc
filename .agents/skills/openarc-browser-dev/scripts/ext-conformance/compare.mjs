// Compares a results file against the ground truth. Usage: node compare.mjs <openarc.json> [chrome-152.json]
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const mine = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const truth = JSON.parse(readFileSync(process.argv[3] ?? join(here, 'chrome-152.json'), 'utf8'))
for (const [label, key] of [['worker', 'surface'], ['extension page', 'pageSurface']]) {
  let total = 0, lacking = 0
  const lines = []
  for (const [name, ns] of Object.entries(truth[key] ?? {})) {
    if (!ns.present) continue
    const here = mine[key]?.[name]
    const inChrome = ns.total - ns.missing.length
    total += inChrome
    if (!here?.present) { lacking += inChrome; lines.push(`  ${name}: whole namespace (${inChrome})`); continue }
    const gap = here.missing.filter((m) => !ns.missing.includes(m))
    lacking += gap.length
    if (gap.length) lines.push(`  ${name}: ${gap.join(' ')}`)
  }
  console.log(`\nAPI surface in the ${label}: ${total - lacking}/${total} members Chrome 152 has`)
  console.log(lines.join('\n'))
}
const names = Object.keys(truth.tests)
const failed = names.filter((n) => !mine.tests[n]?.ok)
console.log(`\nBehaviour: ${names.length - failed.length}/${names.length} tests pass (Chrome 152: ${names.filter((n) => truth.tests[n].ok).length}/${names.length})`)
for (const n of failed) console.log(`  FAIL ${n}  — ${mine.tests[n]?.error ?? 'not run'}`)
