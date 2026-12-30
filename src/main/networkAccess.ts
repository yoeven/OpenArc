import { BlockList } from 'node:net'
import type { Session, WebContents } from 'electron'

export type NetworkPermission = 'local-network' | 'loopback-network'

// Electron reports an opaque initiator for downloads from our one-use about:blank pages.
// Bind the first URL to the actual request, then recheck host access on every redirect.
const extensionDownloads = new WeakMap<WebContents, { url: string; id?: number; permitted(url: string): boolean }>()

export function prepareExtensionDownload(page: WebContents, url: string, permitted: (url: string) => boolean): () => void {
  const request = { url: url.split('#', 1)[0], permitted }
  extensionDownloads.set(page, request)
  return () => {
    if (extensionDownloads.get(page) === request) extensionDownloads.delete(page)
  }
}

export function extensionDownloadAllowed(ses: Session, page: WebContents, details: Electron.OnBeforeRequestListenerDetails): boolean {
  const request = extensionDownloads.get(page)
  if (!request || details.initiatorOrigin !== 'null' || details.resourceType !== 'other' || !/^https?:/.test(details.url)) return false
  if (page.isDestroyed() || page.session !== ses || page.getURL() !== 'about:blank') return false
  if (details.webContentsId !== page.id || (details.webContents && details.webContents !== page)) return false
  const frame = details.frame
  if (frame && (frame.isDestroyed() || frame.detached || frame !== page.mainFrame)) return false
  if (request.id === undefined && request.url === details.url.split('#', 1)[0]) request.id = details.id
  if (request.id === undefined || request.id !== details.id) return false
  try {
    return request.permitted(details.url)
  } catch {
    return false
  }
}

const local = new BlockList()
local.addSubnet('10.0.0.0', 8)
local.addSubnet('172.16.0.0', 12)
local.addSubnet('192.168.0.0', 16)
local.addSubnet('169.254.0.0', 16)
local.addSubnet('100.64.0.0', 10)
local.addSubnet('fc00::', 7, 'ipv6')
local.addSubnet('fe80::', 10, 'ipv6')
const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8)
loopback.addAddress('0.0.0.0')
loopback.addAddress('::1', 'ipv6')
loopback.addAddress('::', 'ipv6')

// webRequest runs before DNS. Never send site hostnames to a separate resolver.
function addressSpace(hostname: string): NetworkPermission | undefined {
  const host = hostname.replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback-network'
  if (host.endsWith('.local') || host.endsWith('.home.arpa') || host.endsWith('.lan')) return 'local-network'
  const v6 = host.startsWith('[')
  if (!v6 && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) return
  const address = v6 ? host.slice(1, -1) : host
  const type = v6 ? 'ipv6' : 'ipv4'
  if (loopback.check(address, type)) return 'loopback-network'
  if (local.check(address, type)) return 'local-network'
}

export function networkPermission(url: string, origin: string): NetworkPermission | undefined {
  // Skip URL parsing for ordinary public hosts on this hot path. WebRequest URLs are canonical.
  if (!/^(?:wss?|https?):\/\/(?:[^/?#@]*@)?(?:[0-9]|\[|(?:[^/?#:]+\.)?(?:localhost|local|home\.arpa|lan)\.?(?:[:/]|$))/.test(url)) return
  const dest = URL.parse(url)
  const target = dest && addressSpace(dest.hostname)
  if (!target) return
  const from = URL.parse(origin)
  if (from && !/^https?:$/.test(from.protocol)) return
  const source = from && addressSpace(from.hostname)
  if (source === 'loopback-network' || source === target) return
  return target
}
