// The names on `chrome` and one level below, in the context that runs it. 'f' function, 'e' event, 'o' object, else the type.
function oaShape() {
  const kind = (v) => (typeof v === 'function' ? 'f' : v && typeof v === 'object' ? (typeof v.addListener === 'function' ? 'e' : 'o') : typeof v)
  const out = {}
  if (typeof chrome !== 'object' || !chrome) return typeof chrome
  for (const name of Object.keys(chrome).sort()) {
    let v
    try { v = chrome[name] } catch (e) { continue }
    if (v === undefined) continue
    if (kind(v) !== 'o') { out[name] = kind(v); continue }
    out[name] = {}
    for (const key of Object.keys(v).sort()) {
      let m
      try { m = v[key] } catch (e) { continue }
      if (m !== undefined) out[name][key] = kind(m)
    }
  }
  return out
}
