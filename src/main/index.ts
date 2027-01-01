import { nativeWindows } from './nativeWindows'
import { linkDestination, savedLinkSpace } from '@shared/linkRouting'
import { mark } from './perf'
import { app, autoUpdater, components, dialog, nativeTheme, protocol, session } from 'electron'
import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Rect, WindowState } from '@shared/types'
import { startMaintenance } from './archive'
import { cookieBlockingAtLaunch, hardwareAccelerationAtLaunch, relaunchConfirmed, relaunchRequested } from './browserSettings'
import { setupClientCertificates } from './clientCertificates'
import { clearOnExit } from './clearOnExit'
import { compressCachesAfterQuit, compressCachesWhenAway, stopCompressingCaches } from './cacheCompression'
import { refreshDefaultBrowser } from './commands'
import { flushExtensionDownloads } from './extapi/data'
import { watchGpuRecovery } from './gpuRecovery'
import { registerIpc } from './ipc'
import { watchLittleArcGlobalShortcut } from './littleArcShortcut'
import { rebuildMenu, watchMenuInputs } from './menu'
import { discardCustomDockIcon } from './dock'
import { cleanUserAgent, initProfiles, preconnectRestoredTabs, privateDownloadsOnQuit, profileSession, usedProfileSessions } from './profiles'
import { applyPendingStorageImports, dropImportBackups, hasPendingSessionCookies, restorePendingSessionCookies } from './storageImport'
import { canEncrypt, unfinishedSaves } from './secrets'
import { retryNotificationSaves } from './webNotifications'
import { flushLocalIndexes } from './siteData'
import { beginSession, offerStartupRecovery } from './startupRecovery'
import { store } from './store'
import { tabs } from './tabs'
import { installStagedUpdate } from './selfUpdate'
import { scheduleUpdateChecks } from './updater'
import { isolatedTestVault } from './vaultIsolation'
import { pip } from './pip'
import { refuseRemoteDebugging } from './uiSecurity'
import { windows } from './windows'
import { setupCertificateErrors } from './errorPages'

protocol.registerSchemesAsPrivileged([
  { scheme: 'openarc', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } }
])

app.setName('OpenArc')
setupClientCertificates()
// Data used to live under the old "Open Arc" name; carry it over once. Test runs pass --user-data-dir.
if (!app.commandLine.hasSwitch('user-data-dir')) {
  const userData = join(app.getPath('appData'), 'OpenArc')
  const legacy = join(app.getPath('appData'), 'Open Arc')
  if (!existsSync(userData) && existsSync(legacy)) renameSync(legacy, userData)
  app.setPath('userData', userData)
} else if (app.commandLine.hasSwitch('oa-isolated-test') && app.commandLine.hasSwitch('use-mock-keychain')) {
  const home = join(app.getPath('userData'), 'home')
  const downloads = join(home, 'Downloads')
  mkdirSync(downloads, { recursive: true })
  app.setPath('home', home)
  app.setPath('downloads', downloads)
}
// Chrome extension service-worker preloads only run in sandboxed renderers.
app.enableSandbox()
refuseRemoteDebugging()
function addFeatures(key: string, ...names: string[]): void {
  app.commandLine.appendSwitch(key, [app.commandLine.getSwitchValue(key), ...names].filter(Boolean).join(','))
}
// Save the loaded PDF. Chromium's URL-based fallback can lose uncached POST responses.
addFeatures('enable-features', 'OverlayScrollbar', 'PdfGetSaveDataInBlocks')
// Electron 44 lacks the background fetch service, FedCM account chooser and payment UI.
addFeatures('disable-blink-features', 'BackgroundFetch', 'FedCm')
addFeatures('disable-features', 'WebPayments')
const primary = app.requestSingleInstanceLock()
if (!primary) app.quit()
else {
  stopCompressingCaches()
  if (!hardwareAccelerationAtLaunch()) app.disableHardwareAcceleration()
  if (cookieBlockingAtLaunch()) addFeatures('enable-features', 'ForceThirdPartyCookieBlockingEnabled')
}

const pendingUrls: { url: string; sourceApp?: string }[] = []
let ready = false
let closingData: 'waiting' | 'finished' | undefined

/** Preserve distinct source-app routes while merging duplicate launch deliveries. */
function flushLaunchLinks(): void {
  const identified = new Set(pendingUrls.filter(link => link.sourceApp).map(link => link.url))
  const seen = new Set<string>()
  for (const { url, sourceApp } of pendingUrls) {
    if (!sourceApp && identified.has(url)) continue
    const key = JSON.stringify([sourceApp?.toLowerCase(), url])
    if (seen.has(key)) continue
    seen.add(key)
    openExternalLink(url, sourceApp)
  }
  pendingUrls.length = 0
}

function openExternalLink(url: string, sourceApp?: string): void {
  if (closingData) return
  const parsed = URL.parse(url)
  if (!parsed || !['https:', 'http:', 'file:'].includes(parsed.protocol)) return
  if (!ready) {
    pendingUrls.push({ url: parsed.href, sourceApp })
    return
  }
  const { settings, spaces } = store.state
  const destination = settings.linkRouting ? linkDestination(parsed.href, settings, spaces, true, sourceApp) : settings.openExternalLinksInLittleArc ? 'little' : 'recent'
  if (destination === 'little') {
    const active = windows.focused()
    const regular = windows.anyMain()?.state
    const recent = savedLinkSpace(spaces, regular?.activeSpaceId ?? store.state.lastSession.activeSpaceId)
    const profileId = active?.kind === 'little' ? active.state.profileId : recent?.profileId
    const existing = windows.all().find((w) => {
      if (w.kind !== 'little' || w.win.isDestroyed() || w.state?.profileId !== profileId || w.state.peekTabId || w.hasPendingInput) return false
      const id = w.activeTabId()
      return id && URL.parse(store.state.tabs[id]?.url ?? '')?.href === parsed.href && tabs.canReuseLittlePage(id, parsed.href)
    })
    if (existing) existing.reveal('tab')
    else windows.createLittle({ url, profileId })
  } else {
    const spaceId = destination?.startsWith('space:') ? destination.slice(6) : undefined
    const existing = windows.linkWindow(spaceId)
    if (!existing) {
      windows.createMain({ blank: true, url, spaceId })
      return
    }
    existing.newTab({ url, spaceId })
    existing.reveal('tab')
  }
}

function launchArguments(argv: string[], cwd = process.cwd()): { urls: string[]; restartArgs: string[] } {
  const urls: string[] = []
  const restartArgs: string[] = []
  for (const [index, arg] of argv.entries()) {
    // In development Electron's first positional argument is the application itself.
    if (process.defaultApp && index === 0 && /\.[cm]?js$/i.test(arg)) {
      restartArgs.push(arg)
    } else if (/^(https?|file):/i.test(arg) && URL.canParse(arg)) {
      urls.push(arg)
    } else if (!arg.startsWith('-') && !/^[a-z][a-z0-9+.-]*:/i.test(arg) && /\.(?:html?|xhtml|shtml|mht(ml)?|pdf|svg|png|jpe?g|gif|webp|avif|bmp|ico|txt|text|md|markdown|json|xml|css|m?js|webm|mp4|m4v|wav|mp3|m4a|flac|ogg|oga|ogv|opus)$/i.test(arg)) {
      urls.push(pathToFileURL(resolve(cwd, arg)).href)
    } else restartArgs.push(arg)
  }
  return { urls, restartArgs }
}

// Electron otherwise replays even links and documents closed before a settings restart.
const launch = launchArguments(process.argv.slice(1))

app.on('open-url', (event, url) => {
  event.preventDefault()
  if (/^https?:/i.test(url)) openExternalLink(url, nativeWindows()?.linkSourceApp?.() || undefined)
})

app.on('open-file', (event, path) => {
  event.preventDefault()
  openExternalLink(pathToFileURL(path).toString())
})

app.on('second-instance', (_event, argv, cwd) => {
  if (closingData) return
  const { urls } = launchArguments(argv.slice(1), cwd)
  if (urls.length) urls.forEach(url => openExternalLink(url))
  else if (ready) (windows.focused() ?? windows.createMain()).reveal('window')
})

// A first-time CDM download can take much longer than the initial navigation budget.
function widevineReady(): { startup: Promise<void>; installed: Promise<boolean> } {
  let deadline: NodeJS.Timeout
  const installed = components.whenReady([components.WIDEVINE_CDM_ID]).then(
    () => {
      mark('widevine')
      return true
    },
    (err: Error) => {
      console.warn('Widevine unavailable:', err.message)
      return false
    }
  )
  const fallback = new Promise<void>((resolve) => {
    deadline = setTimeout(resolve, 3000)
  })
  const startup = Promise.race([installed, fallback]).then(() => clearTimeout(deadline))
  return { startup, installed }
}

// Chromium deletes every cookie it can't decrypt. A refused Keychain read has to stop launch before a profile opens.
// Cookies and the async encryptor share one key read per process, so this never asks twice.
async function keychainReady(): Promise<boolean> {
  return await canEncrypt() || dialog.showMessageBoxSync({
    type: 'warning',
    message: 'OpenArc can’t open its Keychain item',
    detail: 'Quit, reopen OpenArc and choose Always Allow for “OpenArc Safe Storage”.\n\nIf you continue without it, you will be signed out of every site.',
    buttons: ['Quit OpenArc', 'Continue and Sign Out'],
    defaultId: 0,
    cancelId: 0
  }) === 1
}

if (primary) app.whenReady().then(async () => {
  mark('ready')
  // The read runs on a worker thread while the saved state loads.
  const keychain = process.platform === 'darwin' && app.isPackaged && !isolatedTestVault && keychainReady()
  watchGpuRecovery()
  const widevine = widevineReady()
  tabs.waitForWidevine(widevine.startup)
  store.load()
  mark('store-loaded')
  if (keychain && !await keychain) return app.exit(1)
  mark('keychain-ready')
  app.userAgentFallback = cleanUserAgent(app.userAgentFallback)
  session.defaultSession.setUserAgent(cleanUserAgent(session.defaultSession.getUserAgent()))
  const interrupted = beginSession()
  const restore = store.state.settings.restoreSession && !interrupted
  store.deferDormantIcons = !restore
  const storageImport = applyPendingStorageImports(new Set(store.state.profiles.map(profile => profile.id)))
  if (storageImport.error) {
    dialog.showMessageBoxSync({
      type: 'warning',
      message: storageImport.applied ? 'Website data imported with a warning' : 'Website data import stopped',
      detail: storageImport.error,
      buttons: [storageImport.recoveryRequired ? 'Quit OpenArc' : 'Continue']
    })
    if (storageImport.recoveryRequired) return app.exit(1)
  }
  initProfiles()
  if (hasPendingSessionCookies()) {
    await Promise.race([
      restorePendingSessionCookies(id => (store.state.profiles.some(p => p.id === id) ? profileSession(id) : null)),
      new Promise<void>(resolve => setTimeout(resolve, 3000))
    ])
  }
  if (restore) preconnectRestoredTabs()
  mark('profiles-ready')
  setupCertificateErrors()
  registerIpc(widevine.installed)
  refreshDefaultBrowser()
  app.on('did-become-active', refreshDefaultBrowser)
  rebuildMenu()
  watchMenuInputs()
  nativeTheme.on('updated', () => {
    store.update(() => undefined, { persist: false })
    if (store.state.settings.shareThemeData) tabs.syncAllThemeData()
  })

  discardCustomDockIcon()
  mark('setup-done')
  const main = windows.createMain({ blank: !restore })
  if (interrupted) offerStartupRecovery(main)
  mark('window-created')
  // Launch Services can deliver the same launch URL through both argv and open-url.
  for (const url of launch.urls) openExternalLink(url)
  ready = true
  flushLaunchLinks()

  startMaintenance()
  compressCachesWhenAway()
  scheduleUpdateChecks()
  watchLittleArcGlobalShortcut()
  pip.init()
})

app.on('activate', () => {
  if (ready && !closingData && !windows.all().some((w) => w.kind === 'main')) windows.createMain()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

type QuitState = { relaunch: boolean; window?: WindowState; bounds?: Rect }
let quitting: QuitState | null = null
let updating: QuitState | null = null

function focusedSession(relaunch: boolean): QuitState | null {
  const main = windows.anyMain()
  return main?.state ? { relaunch, window: structuredClone(main.state), bounds: main.placement() } : null
}

// Native updates close windows before app emits before-quit.
if (app.isPackaged) autoUpdater.on('before-quit-for-update', () => {
  updating = focusedSession(false)
  if (updating?.window) store.rememberWindow(updating.window, updating.bounds)
  store.persistNow()
})
app.on('before-quit', (event) => {
  if (closingData === 'waiting') return event.preventDefault()
  if (closingData === 'finished') return
  // A window can cancel a previous attempt even after the app confirmation.
  quitting = null
  const update = updating
  updating = null
  if (event.defaultPrevented) return
  const relaunch = relaunchRequested()
  const pending = privateDownloadsOnQuit()
  const drafts = windows.all().some(w => w.hasLocalDrafts)
  const draftWarning = drafts ? ' Unsaved changes on some open pages may be lost.' : ''
  if (pending) {
    const choice = dialog.showMessageBoxSync({
      type: 'question',
      message: relaunch ? 'Cancel downloads and restart OpenArc?' : 'Cancel downloads and quit OpenArc?',
      detail: (pending === 1 ? 'An Incognito download is unfinished. Keep OpenArc open to finish it.' : `${pending} Incognito downloads are unfinished. Keep OpenArc open to finish them.`) + draftWarning,
      buttons: ['Continue Downloading', relaunch ? 'Cancel Downloads and Restart' : 'Cancel Downloads and Quit'],
      defaultId: 0,
      cancelId: 0
    })
    if (choice !== 1) return event.preventDefault()
    // Quit closes all windows in this turn. A veto must not authorize a later window close.
    windows.downloadQuitApproved = true
    setImmediate(() => { windows.downloadQuitApproved = false })
  } else if (drafts || (store.state.settings.warnBeforeQuit && !relaunchConfirmed() && windows.all().length > 0)) {
    const choice = dialog.showMessageBoxSync({
      type: 'question',
      message: relaunch ? 'Restart OpenArc?' : 'Quit OpenArc?',
      detail: (relaunch ? 'Save your work first. Restarting closes calls and Incognito windows. Your Spaces and saved tabs will be here when you come back.' : 'Your Spaces and tabs will be here when you come back.') + draftWarning,
      buttons: [relaunch ? 'Restart' : 'Quit', 'Cancel'],
      defaultId: drafts ? 1 : 0,
      cancelId: 1
    })
    if (choice !== 0) return event.preventDefault()
  }
  quitting = focusedSession(relaunch) ?? update ?? { relaunch }
  // An asynchronous window veto would cancel an already accepted application quit.
  windows.quitting = true
  setImmediate(() => { windows.quitting = false })
  store.persistNow()
})
// Wait until every window has accepted closing, while history and notification registries are still available.
app.prependListener('will-quit', (event: Electron.Event) => {
  if (closingData === 'waiting') return event.preventDefault()
  if (!ready || event.defaultPrevented || closingData) return
  const tasks: Promise<void>[] = []
  for (const [id, ses] of usedProfileSessions()) {
    const rule = store.state.profiles.find(p => p.id === id)?.cookieRules?.onExit
    if (rule && (rule.mode === 'clear' || rule.domains?.length)) tasks.push(clearOnExit(ses, rule.mode, rule.domains))
    if (rule?.mode === 'clear') tasks.push(dropImportBackups(id))
  }
  retryNotificationSaves()
  const saves = unfinishedSaves()
  if (saves) tasks.push(saves)
  if (!tasks.length) return
  event.preventDefault()
  closingData = 'waiting'
  windows.clearingData = true
  const finish = (failed: boolean) => {
    if (closingData !== 'waiting') return
    closingData = 'finished'
    clearTimeout(limit)
    if (failed) console.warn('Some site data could not be cleared on quit')
    app.quit()
  }
  const limit = setTimeout(() => finish(true), 45_000)
  void Promise.allSettled(tasks).then(results => finish(results.some(result => result.status === 'rejected')))
})
app.on('will-quit', event => {
  if (event?.defaultPrevented) return
  flushLocalIndexes()
  flushExtensionDownloads()
  // Closing several windows can otherwise overwrite the initiating window's selection.
  if (quitting?.window) store.rememberWindow(quitting.window, quitting.bounds)
  store.persistNow()
})
app.once('quit', () => {
  installStagedUpdate()
  // Electron cannot cancel an already scheduled relaunch.
  if (quitting?.relaunch) app.relaunch({ args: launch.restartArgs })
  else if (primary) compressCachesAfterQuit()
})

app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', (event) => event.preventDefault())
  // Browser commands use loadURL directly. No web document or redirect should enter a privileged page.
  wc.on('will-frame-navigate', (event) => {
    if (event.url.startsWith('openarc:') && (!event.isMainFrame || !event.initiator?.url.startsWith('openarc:'))) event.preventDefault()
  })
  wc.on('will-redirect', (event) => {
    if (event.url.startsWith('openarc:')) event.preventDefault()
  })
})
