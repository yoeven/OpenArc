// Shared by the worker, extension pages and content scripts: which documented chrome.* members exist here.
async function oaSurface() {
  const ref = await (await fetch(chrome.runtime.getURL('ref.json'))).json()
  const out = {}
  for (const [name, ns] of Object.entries(ref)) {
    if (ns.skip) continue
    let obj = chrome
    try {
      for (const part of name.split('.')) obj = obj?.[part]
    } catch (e) {
      obj = undefined
    }
    const missing = []
    if (obj === undefined || obj === null) {
      out[name] = { present: false, total: Object.keys(ns.functions).length + Object.keys(ns.events).length + Object.keys(ns.properties).length }
      continue
    }
    const get = (k) => { try { return obj[k] } catch (e) { return undefined } }
    for (const [k, tag] of Object.entries(ns.functions)) if (typeof get(k) !== 'function') missing.push(k + '()' + (tag.deprecated ? '*' : ''))
    for (const [k, tag] of Object.entries(ns.events)) { const ev = get(k); if (!ev || typeof ev.addListener !== 'function' || typeof ev.removeListener !== 'function' || typeof ev.hasListener !== 'function') missing.push(k + (tag.deprecated ? '*' : '')) }
    for (const k of Object.keys(ns.properties)) if (get(k) === undefined) missing.push('.' + k)
    out[name] = { present: true, total: Object.keys(ns.functions).length + Object.keys(ns.events).length + Object.keys(ns.properties).length, missing }
  }
  return out
}
