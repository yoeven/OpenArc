const kind = (v) => (typeof v === 'function' ? 'f' : v && typeof v === 'object' ? (typeof v.addListener === 'function' ? 'e' : 'o') : typeof v)
const shape = (root) => {
  if (typeof root !== 'object' || !root) return typeof root
  const out = {}
  for (const name of Object.keys(root).sort()) {
    const v = root[name]
    if (v === undefined) continue
    if (kind(v) !== 'o') { out[name] = kind(v); continue }
    out[name] = {}
    for (const key of Object.keys(v).sort()) if (v[key] !== undefined) out[name][key] = kind(v[key])
  }
  return out
}
let main
window.addEventListener('message', (e) => { if (e.source === window && e.data && e.data.oaMinMain) main = e.data.oaMinMain })
chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (!m) return
  if (m.cmd === 'shape') reply({ v: shape(chrome) })
  else if (m.cmd === 'facts') {
    const manifest = chrome.runtime.getManifest()
    reply({ v: { keys: Object.keys(manifest), scripts: manifest.content_scripts, permissions: manifest.permissions, optional: manifest.optional_permissions, hosts: manifest.host_permissions, locale: manifest.current_locale, greeting: chrome.i18n.getMessage('greeting'), ui: chrome.i18n.getMessage('@@ui_locale') } })
  }
  else if (m.cmd === 'main') {
    const wait = (n) => (main || n <= 0 ? reply({ v: main || 'the page did not say' }) : setTimeout(() => wait(n - 1), 50))
    wait(40)
    return true
  }
})
