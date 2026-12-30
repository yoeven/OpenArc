const { parse } = require('tldts')

function publicHost(host) {
  const parsed = parse(host, { detectSpecialUse: true })
  return parsed.hostname === host && URL.parse('https://' + host)?.hostname === host && parsed.isIcann && parsed.domain && !parsed.isSpecialUse && !host.endsWith('.arpa') &&
    host.length <= 253 && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
}

const GOOGLE_PUSH = Object.freeze({ google: true, relay: 'tls://mtalk.google.com:5228', origin: 'https://fcm.googleapis.com' })

// Public infrastructure addresses only, never account credentials. Defaults to Google FCM directly.
function pushConfig(env) {
  const relay = env.OPENARC_PUSH_URL
  const origin = env.OPENARC_PUSH_ORIGIN
  const provider = env.OPENARC_PUSH_PROVIDER
  if (provider) {
    if ((provider !== 'google' && provider !== 'none') || relay || origin) {
      throw Error('Set OPENARC_PUSH_PROVIDER=google or none alone, or omit it to configure Autopush')
    }
    return provider === 'none' ? null : { ...GOOGLE_PUSH }
  }
  if (!relay && !origin) return { ...GOOGLE_PUSH }
  const socket = URL.parse(relay)
  const service = URL.parse(origin)
  const valid = (input, url, protocol) => url && url.protocol === protocol && !url.username && !url.password &&
    (input === url.href || input + '/' === url.href) && !/[?#@]/.test(input) && url.port !== '0' && publicHost(url.hostname)
  if (!valid(relay, socket, 'wss:') || !valid(origin, service, 'https:') || service.pathname !== '/' || !['/', '/ws', '/ws/'].includes(socket.pathname)) {
    throw Error('Set OPENARC_PUSH_URL to the public wss:// Autoconnect service and OPENARC_PUSH_ORIGIN to its public https:// endpoint origin. Omit credentials, tokens and parameters.')
  }
  const fcm = new Set(['fcm.googleapis.com', 'jmt17.google.com', 'fcmregistrations.googleapis.com', 'mtalk.google.com'])
  if (fcm.has(socket.hostname) || fcm.has(service.hostname)) {
    throw Error('OPENARC_PUSH_URL and OPENARC_PUSH_ORIGIN require an Autopush deployment. Google FCM endpoints do not implement its browser connection protocol.')
  }
  return { relay: socket.href, origin: service.origin }
}

module.exports = { publicHost, pushConfig }
