// Optional local compatibility patch for Raycast's Google Meet extension.
// No changes without --apply. Raycast updates can replace the command bundles.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'

const mode = process.argv[2] || '--check'
if (!['--check', '--apply', '--restore'].includes(mode)) throw Error('Use --check, --apply or --restore')
const root = join(homedir(), '.config/raycast/extensions')
const matches = readdirSync(root, { withFileTypes: true }).filter(entry => {
  if (!entry.isDirectory()) return false
  const file = join(root, entry.name, 'package.json')
  if (!existsSync(file)) return false
  const pkg = JSON.parse(readFileSync(file, 'utf8'))
  return pkg.name === 'google-meet' && pkg.author === 'vitoorgomes'
})
if (matches.length !== 1) throw Error('Expected one installed Raycast Google Meet extension')
const folder = join(root, matches[0].name)
const backupDir = join(homedir(), '.config/openarc/raycast-backups', matches[0].name)
const names = ['default-profile', 'default-profile-and-refocus', 'manual-profile', 'manual-profile-and-refocus']

// Reuse the existing Arc adapter. Ignore rooms already open when the command
// starts, so the first poll cannot copy an older call while /new redirects.
function patch(source) {
  const list = '"Dia","Ardia","Aside"'
  const adapter = /case"Arc":case"Dia":case"Ardia":return (\w+)\(e\);/g
  const found = [...source.matchAll(adapter)]
  if (source.includes('"OpenArc"') || source.split(list).length !== 2 || found.length !== 1 || !source.includes('(e,t){switch(e){case"Safari"')) {
    throw Error('Unrecognized or updated extension. No files changed.')
  }
  const insert = `case"OpenArc":{
    const source=${found[0][1]}(e), existing=new Set();
    const room=url=>url.split(/[?#]/,1)[0].toLowerCase();
    return {...source,async openCreationUrl(url){
      for(const address of await source.getCandidateUrls().catch(()=>[]))existing.add(room(address));
      await require("@raycast/api").open(url,t);
    },async getCandidateUrls(){
      return (await source.getCandidateUrls()).filter(url=>!existing.has(room(url)));
    }};
  }`
  return source.replace(list, '"Dia","Ardia","OpenArc","Aside"').replace(adapter, match => match + insert)
}

const plans = names.map(name => {
  const file = join(folder, name + '.js')
  const backup = join(backupDir, name + '.js.original')
  if (!lstatSync(file).isFile()) throw Error('Expected a regular command bundle')
  const current = readFileSync(file, 'utf8')
  const original = existsSync(backup) ? readFileSync(backup, 'utf8') : current
  const patched = patch(original)
  new Script(patched, { filename: file })
  if (current !== original && current !== patched) throw Error('Raycast updated the extension. Previous backups are preserved. No files changed.')
  return { file, backup, current, original, patched }
})

for (const { file, backup, current, original, patched } of plans) {
  const desired = mode === '--restore' ? original : patched
  if (mode === '--check' || current === desired) {
    console.log(current === patched ? 'Patched' : 'Original', file)
    continue
  }
  mkdirSync(backupDir, { recursive: true, mode: 0o700 })
  if (!existsSync(backup)) writeFileSync(backup, original, { flag: 'wx', mode: 0o600 })
  const temp = file + '.openarc-' + process.pid
  writeFileSync(temp, desired, { flag: 'wx', mode: 0o600 })
  renameSync(temp, file)
  console.log(mode === '--restore' ? 'Restored' : 'Patched', file)
}
