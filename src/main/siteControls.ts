import { clipboard, ClipboardItem, dialog, Menu, type MenuItem, type MenuItemConstructorOptions, nativeImage, screen, ShareMenu, type NativeImage, type WebContents } from 'electron'
import type { ExtensionSiteAccess } from '@shared/actions'
import type { Rect } from '@shared/types'
import { isDevModeSite, isLocalDevHost, shownUrl } from '@shared/urls'
import { registrableDomain } from '@shared/domains'
import { deleteSiteCookies } from './browserSettings'
import { privateCookieDebugger } from './privateCookies'
import { runCommand } from './commands'
import { certificateFor, extensionManagerFor, extensionsFor } from './profiles'
import { allowedSites } from './extensionAccess'
import { extensionHostRequest } from './extensionApis'
import { invalidCertificateFor } from './errorPages'
import { hasCertificateException, turnOnCertificateWarnings } from './certificateExceptions'
import { copyText, pageLink } from './linkCopy'
import { store } from './store'
import { tabs } from './tabs'
import { windows, type BrowserWindowController } from './windows'

/** Tallest screenshot (device pixels) Chromium reliably renders in one pass. */
const MAX_CAPTURE_PX = 16384

/** `api` is private in electron-chrome-extensions' typings. */
interface BrowserActionApi {
  activateClick(details: { extensionId: string; tabId: number; anchorRect: Rect; alignment: string }): void
}

export function shareTab(win: BrowserWindowController, tabId: string, anchor?: Rect): void {
  const tab = tabs.get(tabId)
  if (!tab || win.focusedTabId() !== tabId) return
  if (process.platform !== 'darwin') return tabs.copyUrl(tabId, false, win)
  shareLink(win, pageLink(shownUrl(tab)), anchor)
}

export function shareLink(win: BrowserWindowController, url: string, anchor?: Rect): void {
  if (process.platform !== 'darwin') return void copyText(win, url)
  const at = anchor && { x: Math.round(anchor.x), y: Math.round(anchor.y + anchor.height) }
  new ShareMenu({ urls: [url] }).popup({ window: win.win, ...at })
}

export async function captureTab(tabId: string, fullPage = false): Promise<void> {
  const wc = tabs.view(tabId)?.webContents
  const win = windows.forTab(tabId)
  if (!wc || wc.isDestroyed() || !win || win.focusedTabId() !== tabId) return
  let navigated = false
  const onNavigation = (): void => { navigated = true }
  const current = (): boolean => !navigated && !wc.isDestroyed() && !win.win.isDestroyed() &&
    win.focusedTabId() === tabId && tabs.view(tabId)?.webContents === wc
  wc.once('did-navigate', onNavigation)
  try {
    const full = fullPage ? await captureFullPage(wc) : null
    if (!current()) return
    const image = full ?? (await wc.capturePage())
    if (!current() || image.isEmpty()) return
    await copyCapture(tabId, image.toPNG())
  } catch {
    if (current()) win.toast('Couldn’t capture this page')
  } finally {
    wc.off('did-navigate', onNavigation)
  }
}

export async function copyCapture(tabId: string, png: Uint8Array): Promise<void> {
  await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })])
  windows.forTab(tabId)?.toast('Screenshot Copied to Clipboard')
}

/** Null when the page can't be captured past the viewport, e.g. another client holds the debugger. */
async function captureFullPage(wc: WebContents): Promise<NativeImage | null> {
  const shared = privateCookieDebugger(wc)
  if (!shared && wc.debugger.isAttached()) return null
  try {
    if (!shared) wc.debugger.attach('1.3')
  } catch {
    return null
  }
  try {
    const { cssContentSize, cssLayoutViewport, layoutViewport } = await wc.debugger.sendCommand('Page.getLayoutMetrics')
    const ratio = layoutViewport.clientWidth / cssLayoutViewport.clientWidth || 1
    const { data } = await wc.debugger.sendCommand('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: Math.ceil(cssContentSize.width), height: Math.min(Math.ceil(cssContentSize.height), Math.floor(MAX_CAPTURE_PX / ratio)), scale: 1 }
    })
    return nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
  } catch {
    return null
  } finally {
    if (!shared && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach()
  }
}

/** Same as clicking the extension's toolbar button: opens its popup or fires action.onClicked. */
export function activateExtension(win: BrowserWindowController, tabId: string, extensionId: string, anchorRect: Rect): void {
  if (win.kind === 'incognito' || win.focusedTabId() !== tabId) return
  const wc = tabs.view(tabId)?.webContents
  const api = wc && (extensionsFor(wc.session) as unknown as { api: { browserAction: BrowserActionApi } } | undefined)?.api.browserAction
  if (!wc || !api) return
  if (win.overlayKind() === 'siteControls' || win.overlayKind() === 'toolbarExtensions') win.closeOverlay(true)
  try {
    // Toolbar icons are on the right even with a left sidebar. Grow the popup towards the page.
    const onRight = anchorRect.x + anchorRect.width / 2 > win.win.getContentBounds().width / 2
    api.activateClick({ extensionId, tabId: wc.id, anchorRect, alignment: onRight ? 'bottom left' : 'bottom right' })
  } catch (err) {
    console.warn(`Extension action ${extensionId} failed`, err)
  }
}

export async function clearSite(tabId: string, what: 'cache' | 'cookies'): Promise<void> {
  const url = tabs.get(tabId)?.url
  const wc = tabs.view(tabId)?.webContents
  const target = url && URL.parse(url)
  if (!target || !/^https?:$/.test(target.protocol) || !wc || wc.isDestroyed()) return
  const { origin } = target
  const pageUrl = wc.getURL()
  const ses = wc.session
  const samePage = (): boolean => !wc.isDestroyed() && tabs.view(tabId)?.webContents === wc && tabs.get(tabId)?.url === url && wc.getURL() === pageUrl
  try {
    if (what === 'cache') {
      await Promise.all([
        ses.clearData({ dataTypes: ['cache'], origins: [origin], originMatchingMode: 'origin-in-all-contexts' }),
        ses.clearStorageData({ origin, storages: ['cachestorage', 'shadercache'] })
      ])
    } else await deleteSiteCookies(ses, registrableDomain(target))
  } catch {
    if (samePage()) windows.forTab(tabId)?.toast(`Couldn’t clear ${what}`)
    return
  }
  if (!samePage()) return
  tabs.reload(tabId, what === 'cache')
  windows.forTab(tabId)?.toast(what === 'cache' ? 'Cleared cache' : 'Cleared cookies')
}

export function siteMenu(win: BrowserWindowController, tabId: string, anchor: Rect, isCurrent: () => boolean): void {
  const tab = tabs.get(tabId)
  if (!tab) return
  const url = tab.url
  const wc = tabs.view(tabId)?.webContents
  const web = /^https?:/.test(shownUrl(tab))
  const run = (fn: () => unknown) => (): void => {
    if (!isCurrent() || tabs.get(tabId)?.url !== url || tabs.view(tabId)?.webContents !== wc || wc?.isDestroyed()) return
    win.closeOverlay()
    Promise.resolve(fn()).catch((err) => console.error('Site menu action failed', err))
  }
  const menu = Menu.buildFromTemplate([
    { label: 'Clear Cache', enabled: web, click: run(() => clearSite(tabId, 'cache')) },
    { label: 'Clear Cookies', enabled: web, click: run(() => clearSite(tabId, 'cookies')) },
    ...(wc && hasCertificateException(wc.session, url) ? [{
      label: 'Turn On Warnings',
      click: run(async () => {
        await turnOnCertificateWarnings(wc.session, url)
        tabs.reload(tabId)
      })
    }] : []),
    { type: 'separator' },
    ...(win.kind === 'incognito' ? [] : [
      { label: 'Manage Extensions…', click: run(() => runCommand(win, 'extensions.manage')) },
      { label: 'Add Extension…', click: run(() => runCommand(win, 'extensions.store')) },
      { type: 'separator' as const }
    ]),
    { label: 'All Site Settings…', click: run(() => win.newTab({ url: 'openarc://browser-settings/privacy/content' })) }
  ])
  win.popupMenu(menu, { x: Math.round(anchor.x + anchor.width / 2), y: Math.round(anchor.y + anchor.height / 2) })
}

export function toggleDevMode(tabId: string): void {
  const tab = tabs.get(tabId)
  if (!tab || !/^https?:/.test(shownUrl(tab))) return
  const host = URL.parse(tab.url)?.hostname
  if (!host) return
  const settings = store.state.settings
  if (tab.windowScope !== null && store.state.windows[tab.windowScope]?.kind === 'incognito') {
    store.updateWindow(tab.windowScope, (w) => {
      w.privateDevMode = { ...w.privateDevMode, [host]: !isDevModeSite(tab.url, settings, w.privateDevMode) }
    }, false)
    return
  }
  if (isLocalDevHost(host)) {
    store.update((s) => {
      const overrides = { ...s.settings.localDevModeOverrides }
      if (host in overrides) delete overrides[host]
      else overrides[host] = !settings.developerModeOnLocalhost
      s.settings.localDevModeOverrides = overrides
    })
    return
  }
  const sites = settings.devModeSites ?? []
  store.update((s) => void (s.settings.devModeSites = sites.includes(host) ? sites.filter((h) => h !== host) : [...sites, host]))
}

const menuAt = (anchor: Rect): { x: number; y: number } => ({ x: Math.round(anchor.x), y: Math.round(anchor.y + anchor.height + 4) })

export function reloadMenu(win: BrowserWindowController, tabId: string, anchor: Rect): void {
  const wc = tabs.view(tabId)?.webContents
  if (!wc || wc.isDestroyed() || win.focusedTabId() !== tabId || !win.isShowing(tabId)) return
  const url = wc.getURL()
  let navigated = false
  const invalidate = (): void => { navigated = true }
  const current = (): boolean => !navigated && !win.win.isDestroyed() && !wc.isDestroyed() && win.focusedTabId() === tabId &&
    win.isShowing(tabId) && tabs.view(tabId)?.webContents === wc && wc.getURL() === url
  const menu = Menu.buildFromTemplate([
    { label: 'Normal Reload', accelerator: 'CmdOrCtrl+R', click: () => { if (current()) tabs.reload(tabId) } },
    { label: 'Hard Reload', accelerator: 'CmdOrCtrl+Shift+R', click: () => { if (current()) tabs.reload(tabId, true) } },
    {
      label: 'Empty Cache and Hard Reload',
      click: async () => {
        if (!current()) return
        const changed = (): void => invalidate()
        wc.once('did-navigate', changed)
        try {
          await wc.session.clearCache()
          if (current()) tabs.reload(tabId, true)
        } catch {
          if (current()) win.toast('Couldn’t clear cache')
        } finally {
          wc.off('did-navigate', changed)
        }
      }
    }
  ])
  menu.once('menu-will-show', () => {
    wc.once('did-navigate', invalidate)
    menu.once('menu-will-close', () => wc.off('did-navigate', invalidate))
  })
  win.popupMenu(menu, menuAt(anchor))
}

export function splitToolbarMenu(win: BrowserWindowController, tabId: string): void {
  if (win.focusedTabId() !== tabId) return
  const tab = tabs.get(tabs.rowId(tabId))
  if (!tab) return
  const split = tab.splitId ? store.state.splits[tab.splitId] : undefined
  const direction = split?.direction
  const sameGroup = tabs.splitMenuTarget(tab, win)
  const current = () => sameGroup() && win.focusedTabId() === tabId
  const add = (side: 'Right' | 'Left' | 'Top' | 'Bottom') => ({
    label: `Add ${side} Split`,
    enabled: !split || split.tabIds.length < 4,
    click: () => {
      if (current()) runCommand(win, 'split.add' + side)
    }
  })
  const horizontal = [add('Right'), add('Left')]
  const vertical = [add('Top'), add('Bottom')]
  const separator = { type: 'separator' as const }
  win.popupMenu(Menu.buildFromTemplate(!split ? [...horizontal, separator, ...vertical] : [
    ...(split.direction === 'row' ? horizontal : vertical),
    separator,
    {
      label: split.direction === 'row' ? 'Convert to Vertical Split View' : 'Convert to Horizontal Split View',
      click: () => { if (current()) runCommand(win, direction === 'row' ? 'split.vertical' : 'split.horizontal') }
    },
    { label: 'Remove Tab from Split View', click: () => { if (current()) runCommand(win, 'split.remove') } },
    { label: 'Separate All Tabs', click: () => { if (current()) runCommand(win, 'split.expand') } }
  ]))
}

export function extensionToolbarMenu(win: BrowserWindowController, tabId: string, extensionId: string): void {
  if (win.kind === 'incognito' || win.focusedTabId() !== tabId) return
  const wc = tabs.view(tabId)?.webContents
  const ext = wc?.session.extensions.getExtension(extensionId)
  if (!wc || wc.isDestroyed() || !ext) return
  const library = extensionsFor(wc.session) as unknown as { ctx: { store: { buildMenuItems(id: string, type: string): MenuItem[] } } } | undefined
  const items = library?.ctx.store.buildMenuItems(extensionId, 'browser_action') ?? []
  const pinned = store.state.settings.pinnedExtensions.includes(extensionId)
  const manager = extensionManagerFor(wc.session)
  const { siteAccess, origins, grantedOrigins } = manager.details(extensionId)
  const accessMenu: MenuItemConstructorOptions[] = []
  const url = URL.parse(wc.getURL())
  if (url && /^https?:$/.test(url.protocol)) {
    const site = url.protocol + '//' + url.hostname
    const current = (): boolean => !win.win.isDestroyed() && win.focusedTabId() === tabId && tabs.view(tabId)?.webContents === wc &&
      !wc.isDestroyed() && wc.getURL() === url.href && wc.session.extensions.getExtension(extensionId)?.dynamicId === ext.dynamicId
    const update = (action: () => Promise<void>): void => {
      if (!current()) return
      void action().then(() => {
        if (!win.win.isDestroyed()) win.toast('Site access updated. Reload open pages to apply changes.')
      }, () => {
        if (!win.win.isDestroyed()) win.toast('Check site access on the Extensions page.')
      })
    }
    const request = extensionHostRequest(wc, extensionId)
    if (request) accessMenu.push({
      label: 'Allow requested access on ' + request.site.replaceAll('&', '&&'),
      click: () => update(() => request.approve(current))
    })
    if (siteAccess && allowedSites([...origins, ...grantedOrigins], { mode: 'specific', sites: [site] }).length) {
      const choice = (access: ExtensionSiteAccess): void => update(() => manager.setSiteAccess(extensionId, ext.version, siteAccess, access, current))
      const others = siteAccess.sites.filter(value => value !== site)
      const automatic = siteAccess.sites.includes(site)
      accessMenu.push({
        label: 'This can read and change site data',
        submenu: [
          { type: 'radio', label: 'On click', checked: siteAccess.mode !== 'all' && !automatic, click: () => {
            if (siteAccess.mode === 'all' || automatic) choice({ mode: others.length ? 'specific' : 'click', sites: others })
          } },
          { type: 'radio', label: 'On ' + site.replaceAll('&', '&&') + (url.port ? ' (all ports)' : ''), checked: automatic, click: () => {
            if (!automatic) choice({ mode: 'specific', sites: [...others, site] })
          } },
          { type: 'radio', label: 'On all requested sites', checked: siteAccess.mode === 'all', click: () => {
            if (siteAccess.mode !== 'all') choice({ mode: 'all', sites: [] })
          } }
        ]
      })
    }
  }
  const menu = Menu.buildFromTemplate([
    { label: ext.name.replaceAll('&', '&&'), enabled: false },
    { type: 'separator' },
    ...items,
    ...(items.length ? [{ type: 'separator' as const }] : []),
    ...accessMenu,
    {
      label: pinned ? 'Unpin' : 'Pin',
      click: () => store.update((s) => {
        const ids = s.settings.pinnedExtensions.filter((id) => id !== extensionId)
        s.settings.pinnedExtensions = pinned ? ids : [...ids, extensionId]
      })
    },
    { label: 'Manage Extensions…', click: () => runCommand(win, 'extensions.manage') }
  ])
  win.popupMenu(menu)
}

export function extensionMenu(win: BrowserWindowController, tabId: string, anchor: Rect): void {
  if (win.kind === 'incognito' || win.focusedTabId() !== tabId) return
  const tab = tabs.get(tabId)
  if (!tab) return
  const list = (store.state.extensions[tab.profileId] ?? []).filter((e) => e.enabled)
  const menu = Menu.buildFromTemplate([
    ...list.map((ext) => ({ label: ext.name.replaceAll('&', '&&'), click: () => activateExtension(win, tabId, ext.id, anchor) })),
    ...(list.length ? [{ type: 'separator' as const }] : []),
    { label: 'Manage Extensions…', click: () => runCommand(win, 'extensions.manage') },
    { label: 'Add Extension…', click: () => runCommand(win, 'extensions.store') }
  ])
  win.popupMenu(menu, menuAt(anchor))
}

/** Chrome's "Certificate is valid" from the lock: the macOS certificate sheet for the page's host. */
export function showSiteCertificate(win: BrowserWindowController, tabId: string): void {
  const tab = tabs.get(tabId)
  if (!tab) return
  let host = ''
  try {
    host = new URL(tab.url).hostname
  } catch {
    return
  }
  const wc = tabs.view(tabId)?.webContents
  if (!wc || wc.isDestroyed() || !tab.url.startsWith('https:') || wc.getURL() !== tab.url) return win.toast('No certificate for this page')
  const certificate = tab.certError ? invalidCertificateFor(wc) : certificateFor(wc.session, host)
  if (!certificate) return win.toast('No certificate for this page')
  if (win.overlayKind() === 'siteControls') win.closeOverlay(true)
  dialog.showCertificateTrustDialog(win.win, { certificate, message: `${host}: ${certificate.subjectName}` }).catch(() => undefined)
}

/** navigator.share for pages: the macOS share sheet at the pointer. Resolves once the sheet closes. */
export function webShare(wc: WebContents, data: { title?: string; text?: string; url?: string }): Promise<boolean> {
  const tab = tabs.tabForWebContents(wc)
  const win = tab ? windows.forTab(tab.id) : windows.focused()
  if (!win || process.platform !== 'darwin') return Promise.resolve(false)
  const texts = [data.title, data.text].filter((t): t is string => !!t)
  const urls = data.url ? [data.url] : undefined
  const p = screen.getCursorScreenPoint()
  const b = win.win.getContentBounds()
  return new Promise((resolve) => new ShareMenu({ texts: texts.length ? texts : undefined, urls }).popup({ window: win.win, x: p.x - b.x, y: p.y - b.y, callback: () => resolve(true) }))
}
