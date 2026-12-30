import { app, autoUpdater as nativeUpdater, dialog, shell } from 'electron'
import { HOMEPAGE } from '@shared/help'
import type { AppUpdater, UpdateCheckResult, UpdateDownloadedEvent } from 'electron-updater'
import { relaunch } from './browserSettings'
import { profileSession } from './profiles'
import { stageUpdate as stageRelease, takeFailedUpdate } from './selfUpdate'
import { store } from './store'
import { transport } from './threatProtection'
import { windows } from './windows'

let updater: AppUpdater | null = null
let checking: Promise<void> | undefined
let showResult = false
let readyVersion: string | undefined
let scheduled = false
let quitting = false

let transfer: AbortController | undefined

app.once('will-quit', () => {
  quitting = true
  transfer?.abort(new Error('OpenArc is quitting.'))
})

const HOUR = 3_600_000
const checked = (): void => store.update((s) => { s.updateCheckedAt = Date.now() })
// A clock that was set back must not postpone the next check.
const checkedToday = (): boolean => Date.now() >= store.state.updateCheckedAt && Date.now() - store.state.updateCheckedAt < 24 * HOUR

/** The sidebar shows a pill while an update waits. */
function setReady(version?: string): void {
  readyVersion = version
  if (store.state.updateReady !== (version ?? null)) store.update((s) => { s.updateReady = version ?? null }, { persist: false })
}

function isolated(): boolean {
  // The macOS updater cache and the installed app are shared across user data directories.
  return ['oa-isolated-test', 'oa-visible-test', 'use-mock-keychain'].some((flag) => app.commandLine.hasSwitch(flag))
}

/** electron-updater pulls in about 1 MB of code, so it loads on the first real check instead of at launch. */
async function loadUpdater(): Promise<AppUpdater> {
  if (updater) return updater
  // `autoUpdater` is a getter on the CommonJS exports, which import() only exposes through `default`.
  const { autoUpdater } = (await import('electron-updater')).default
  // A late response after a timeout must not start a download on its own.
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.on('error', (err) => {
    setReady()
    console.warn('Auto-update error', err?.message)
  })
  return (updater = autoUpdater)
}

function bounded<T>(start: () => Promise<T>, transfer?: AppUpdater): Promise<T> {
  let cleanup: () => void
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The update request timed out. Try again later.')), transfer ? 120_000 : 60_000)
    const progress = (): void => { timer.refresh() }
    const stop = (): void => reject(new Error('OpenArc is quitting.'))
    app.once('will-quit', stop)
    transfer?.on('download-progress', progress)
    transfer?.on('update-downloaded', progress)
    cleanup = () => {
      clearTimeout(timer)
      app.off('will-quit', stop)
      transfer?.off('download-progress', progress)
      transfer?.off('update-downloaded', progress)
    }
    // The updater only reports progress if a listener exists when the transfer begins.
    start().then(resolve, reject)
  }).finally(() => cleanup())
}

// Keep the stable feed in lockstep with build/release.cjs. MacUpdater can otherwise
// fall back to the wrong architecture if a partial release contains just one ZIP.
export function validateRelease(info: UpdateCheckResult['updateInfo']): void {
  const { version, files } = info
  const invalid = new Error('The update feed does not contain a complete, valid OpenArc release. Try again later.')
  if (typeof version !== 'string' || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version) ||
      !('tag' in info) || info.tag !== 'v' + version || !Array.isArray(files)) throw invalid
  const expected = new Set(['', '-arm64'].flatMap(arch => ['-mac.zip', '.dmg'].map(ext => 'OpenArc-' + version + arch + ext)))
  for (const file of files) {
    if (!file || !expected.delete(file.url) || !Number.isSafeInteger(file.size) || (file.size ?? 0) <= 0 ||
        typeof file.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512)) throw invalid
  }
  if (expected.size) throw invalid
}

async function stageUpdate(client: AppUpdater, result: UpdateCheckResult): Promise<void> {
  validateRelease(result.updateInfo)
  // MacUpdater emits its own update-downloaded before Squirrel even starts checking the ZIP.
  // The transfer promise ends when the ZIP stream finishes, before native verification.
  let cleanup: (() => void) | undefined
  const verified = new Promise<void>((resolve, reject) => {
    if (process.platform !== 'darwin') return resolve()
    let feed: string | undefined
    // After the handoff Squirrel owns the update and no longer accepts cancellation.
    const unsubscribe = showResult ? undefined : store.onChange(() => {
      if (!feed && !showResult && !store.state.settings.autoUpdate) reject(new Error('Automatic updates were turned off.'))
    })
    const handoff = (info: UpdateDownloadedEvent): void => {
      if (info.version !== result.updateInfo.version) return reject(new Error('The downloaded version changed. Try again.'))
      const url = URL.parse(nativeUpdater.getFeedURL())
      if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port) return reject(new Error('Invalid local update handoff.'))
      feed = url.origin
    }
    const ready = (_event: Electron.Event, _notes: string, _name: string, _date: Date, url: string): void => {
      // Each download uses a new loopback server. Ignore callbacks from earlier attempts.
      if (feed && (!url || URL.parse(url)?.origin === feed)) resolve()
    }
    const unavailable = (): void => reject(new Error('macOS could not prepare this update.'))
    client.on('update-downloaded', handoff)
    nativeUpdater.on('update-downloaded', ready)
    nativeUpdater.on('update-not-available', unavailable)
    nativeUpdater.on('error', reject)
    cleanup = () => {
      unsubscribe?.()
      client.off('update-downloaded', handoff)
      nativeUpdater.off('update-downloaded', ready)
      nativeUpdater.off('update-not-available', unavailable)
      nativeUpdater.off('error', reject)
    }
  })
  try {
    await bounded(() => Promise.all([client.downloadUpdate(result.cancellationToken), verified]), client)
  } catch (err) {
    result.cancellationToken?.cancel()
    throw err
  } finally {
    cleanup?.()
  }
}

export function checkForUpdates(interactive = false): Promise<void> {
  if (quitting || isolated()) return Promise.resolve()
  if (!interactive && (!(store.state.hasUpdateFeed || store.state.selfUpdates) || !store.state.settings.autoUpdate || readyVersion)) return Promise.resolve()
  showResult ||= interactive
  return (checking ??= runCheck().catch((err) => console.warn('Update dialog failed', err)).finally(() => {
    checking = undefined
    showResult = false
  }))
}

/** The newest published version above this copy. */
async function newerDownload(stable = false): Promise<string | undefined> {
  const signal = AbortSignal.timeout(15_000)
  const late = new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('Timed out')), { once: true }))
  const list = async (): Promise<{ tag_name?: unknown; draft?: unknown; prerelease?: unknown }[]> => {
    // A separate session keeps cookies and extensions out and follows the Default profile's proxy.
    const network = await transport(profileSession('default'))
    const res = await network.fetch(HOMEPAGE.replace('https://github.com/', 'https://api.github.com/repos/') + '/releases?per_page=20', {
      credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', bypassCustomProtocolHandlers: true, signal
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    return res.json()
  }
  // Tags up to 0.1.7 carry a suffix that the app version omits, so only X.Y.Z counts.
  const parts = (value: unknown): number[] | undefined => /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-[\da-z.-]+)?$/i.exec(typeof value === 'string' ? value : '')?.slice(1).map(Number)
  const compare = (a: number[], b: number[]): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
  const newest = (await Promise.race([late, list()])).filter((r) => r && !r.draft && !(stable && r.prerelease)).map((r) => parts(r.tag_name)).filter((v) => !!v).sort(compare).at(-1)
  const current = parts(app.getVersion())
  if (!newest || !current) throw new Error('No release version to compare')
  return compare(newest, current) > 0 ? newest.join('.') : undefined
}

async function checkDownloads(): Promise<void> {
  const page = HOMEPAGE + '/releases'
  let version: string | undefined
  let failed = false
  try {
    version = await newerDownload()
  } catch (err) {
    failed = true
    console.warn('Release check failed', err instanceof Error ? err.message : err)
  }
  if (quitting) return
  const { response } = await dialog.showMessageBox({
    type: failed ? 'warning' : 'info',
    message: failed ? 'Could not check for a newer version.' : version ? `OpenArc ${version} is available.` : 'No newer version of OpenArc is listed.',
    detail: `You have ${app.getVersion()}. ${failed ? 'Open the downloads page to compare versions.' : version ? 'Download and verify the new image, then quit OpenArc and replace the app in Applications.' : 'This copy uses manual updates.'}\n\n${page}`,
    buttons: ['Open Downloads', 'Close'],
    defaultId: failed || version ? 0 : 1,
    cancelId: 1
  })
  if (response === 0 && !quitting) void shell.openExternal(page)
}

let failedVersion: string | undefined

/** Downloads a signed release from the project's page. See selfUpdate.ts. */
async function runSelfUpdate(): Promise<void> {
  try {
    if (!readyVersion) {
      const failed = takeFailedUpdate()
      if (failed) {
        failedVersion = failed
        const { response } = await dialog.showMessageBox({
          type: 'warning',
          message: `OpenArc ${failed} could not be installed.`,
          detail: 'macOS didn’t let OpenArc replace itself. Allow OpenArc in System Settings → Privacy & Security → App Management, or install the new version from the downloads page.',
          buttons: ['Open Downloads', 'Close'],
          defaultId: 0,
          cancelId: 1
        })
        if (response === 0 && !quitting) void shell.openExternal(HOMEPAGE + '/releases')
        return
      }
      const version = await newerDownload(true)
      if (quitting || (!showResult && (!store.state.settings.autoUpdate || (version && version === failedVersion)))) return
      if (!version) {
        checked()
        if (showResult) await dialog.showMessageBox({ message: 'OpenArc is up to date.', detail: `Version ${app.getVersion()}` })
        return
      }
      if (showResult) windows.focused()?.toast(`Downloading OpenArc ${version}…`)
      const stop = (transfer = new AbortController())
      const unsubscribe = store.onChange(() => {
        if (!showResult && !store.state.settings.autoUpdate) stop.abort(new Error('Automatic updates were turned off.'))
      })
      try {
        const network = await transport(profileSession('default'))
        await stageRelease(version, (url, signal) => network.fetch(url, { credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', bypassCustomProtocolHandlers: true, signal }), stop.signal)
      } finally {
        unsubscribe()
        transfer = undefined
      }
      setReady(version)
      checked()
    }
    if (quitting || !showResult) return
    const { response } = await dialog.showMessageBox({
      type: 'info',
      message: `OpenArc ${readyVersion} is ready to install`,
      detail: 'Restart now to finish updating, or it will install the next time you quit. Restarting closes calls and Incognito windows.\n\nWhen macOS asks about “OpenArc Safe Storage”, enter your Mac password and choose Always Allow to stay signed in to your sites.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1
    })
    if (response === 0 && !quitting) relaunch(true)
  } catch (err) {
    console.warn('Update failed', err instanceof Error ? err.message : err)
    if (showResult && !quitting) await dialog.showMessageBox({ type: 'warning', message: 'Could not update OpenArc.', detail: err instanceof Error && !/net::|HTTP|Command failed|JSON/.test(err.message) ? err.message : 'Check your connection and try again.' })
  }
}

async function runCheck(): Promise<void> {
  if (store.state.selfUpdates) return runSelfUpdate()
  if (!store.state.hasUpdateFeed) {
    if (showResult && HOMEPAGE) return checkDownloads()
    if (showResult) await dialog.showMessageBox({ message: 'This copy of OpenArc uses manual updates.', detail: 'There’s no update feed for this build. Download the latest version from the same source, quit OpenArc and replace the app in Applications.' })
    return
  }
  try {
    const client = await loadUpdater()
    if (quitting || (!showResult && !store.state.settings.autoUpdate)) return
    if (!readyVersion) {
      const result = await bounded(() => client.checkForUpdates())
      if (quitting || (!showResult && !store.state.settings.autoUpdate)) return
      if (!result?.isUpdateAvailable) {
        checked()
        if (showResult && !result) await dialog.showMessageBox({ type: 'warning', message: 'Updates are unavailable for this installation.' })
        else if (showResult) await dialog.showMessageBox({ message: 'OpenArc is up to date.', detail: `Version ${app.getVersion()}` })
        return
      }
      await stageUpdate(client, result)
      setReady(result.updateInfo.version)
      checked()
    }
    // A background update waits in the sidebar.
    if (quitting || !showResult) return
    const version = readyVersion
    const res = await dialog.showMessageBox({
      type: 'info',
      message: `OpenArc ${version} is ready to install`,
      detail: 'Restart now to finish updating, or it will install the next time you quit.',
      buttons: ['Restart Now', 'Later'],
      defaultId: 0,
      cancelId: 1
    })
    if (res.response === 0 && !quitting && readyVersion === version) client.quitAndInstall()
  } catch (err) {
    if (showResult && !quitting) await dialog.showMessageBox({ type: 'warning', message: 'Could not check for updates.', detail: err instanceof Error ? err.message : String(err) })
  }
}

export function scheduleUpdateChecks(): void {
  if (quitting || scheduled || isolated() || !(store.state.hasUpdateFeed || store.state.selfUpdates)) return
  scheduled = true
  let enabled = store.state.settings.autoUpdate
  let timer: ReturnType<typeof setTimeout> | undefined
  // Timers stop while the Mac sleeps, so an hourly look at the clock keeps to one check a day. A failed check gets another try.
  function next(delay: number, due = false): void {
    clearTimeout(timer)
    if (enabled && !quitting) timer = setTimeout(() => {
      if (due || !checkedToday()) void checkForUpdates(false)
      next(HOUR)
    }, delay)
  }
  next(30_000)
  const unsubscribe = store.onChange(() => {
    if (enabled === store.state.settings.autoUpdate) return
    enabled = store.state.settings.autoUpdate
    next(0, true)
  })
  app.once('will-quit', () => {
    unsubscribe()
    clearTimeout(timer)
  })
}
