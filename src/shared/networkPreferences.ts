// Chromium accepts a proxy-rule list. Settings takes one server, never a chain or a DIRECT fallback.
export function proxyServer(value: string): string | null {
  const match = /^(?:(https?|socks[45]?):\/\/)?([\p{L}\p{M}\p{N}._-]+|\[[a-f0-9:.]+\]):(\d{1,5})$/iu.exec(value.trim())
  if (!match) return null
  const [, protocol, host, digits] = match
  const port = Number(digits)
  const url = URL.parse('http://' + host)
  if (!url?.hostname || port < 1 || port > 65535 || url.hostname.startsWith('.') || url.hostname.includes('..')) return null
  const scheme = protocol?.toLowerCase()
  return (scheme ? (scheme === 'socks' ? 'socks5' : scheme) + '://' : '') + url.hostname + ':' + port
}

export function validDnsServer(value: string): boolean {
  if (!/^https:\/\/[^/?#]+/i.test(value) || /[\s\\#\u0000-\u001f\u007f]/.test(value)) return false
  // DoH uses either a POST URL or a GET template. Validate the expanded URL, including IPv6 and port.
  const sample = 'dns-template-test.invalid'
  const expanded = value.replace(/\{([?&+./]?)dns\}/, (_, op: string) => {
    if (op === '?' || op === '&') return op + 'dns=' + sample
    return (op === '+' ? '' : op) + sample
  })
  if (/[{}]/.test(expanded) || expanded.slice(8).split(/[/?]/, 1)[0].includes('@')) return false
  const url = URL.parse(expanded)
  return !!url?.hostname && !url.hostname.includes(sample) && url.port !== '0' && !url.username && !url.password
}
