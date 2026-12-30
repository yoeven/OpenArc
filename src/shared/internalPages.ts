const pages = new Set(['browser-settings', 'chrome-urls', 'extensions', 'history', 'library', 'settings'])

export function isInternalPage(url: URL): boolean {
  return url.protocol === 'openarc:' && pages.has(url.hostname) && !url.port && !url.username && !url.password
}
