// The page's own world: what a site sees on `chrome` with this extension installed.
;(() => {
  const kind = (v) => (typeof v === 'function' ? 'f' : v && typeof v === 'object' ? 'o' : typeof v)
  const out = {}
  if (typeof chrome === 'object' && chrome) {
    for (const name of Object.keys(chrome).sort()) {
      const v = chrome[name]
      if (kind(v) !== 'o') { out[name] = kind(v); continue }
      out[name] = {}
      for (const key of Object.keys(v).sort()) out[name][key] = kind(v[key])
    }
  }
  const report = () => window.postMessage({ oaMinMain: typeof chrome === 'object' && chrome ? out : typeof chrome }, '*')
  report()
  window.addEventListener('DOMContentLoaded', report)
})()
