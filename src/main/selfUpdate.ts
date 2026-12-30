// Updates for copies without an Apple certificate. Squirrel only accepts an app with the same signing identity, and an ad-hoc signature has none,
// so the release's checksums carry their own signature and OpenArc swaps its bundle as it quits.
import { app } from 'electron'
import { execFile, spawn } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { accessSync, constants, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { HOMEPAGE } from '@shared/help'
import updateKey from '@shared/updateKey.json'

type Get = (url: string, signal: AbortSignal) => Promise<Response>

const run = promisify(execFile)
// Electron's fs opens the app.asar inside a bundle as a folder, so it can't delete one.
const discard = (...paths: string[]): Promise<unknown> => run('/bin/rm', ['-rf', ...paths])
const bundle = resolve(dirname(process.execPath), '../..')
// On the same volume as the app, so each rename is instant.
const next = join(dirname(bundle), '.OpenArc-update.app')
const previous = join(dirname(bundle), '.OpenArc-previous.app')
const failure = (): string => join(app.getPath('userData'), 'failed-update')
let staged: string | undefined

/** False in a disk image, a folder this account can't change, or the read-only copy macOS runs before an app is moved. */
export function replaceable(): boolean {
  if (process.platform !== 'darwin' || !HOMEPAGE || !bundle.endsWith('.app') || bundle.includes('/AppTranslocation/')) return false
  try {
    for (const path of [bundle, dirname(bundle)]) accessSync(path, constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** The version that couldn't replace this copy at the last quit. */
export function takeFailedUpdate(): string | undefined {
  try {
    const version = readFileSync(failure(), 'utf8')
    void rm(failure(), { force: true })
    return version
  } catch {
    return undefined
  }
}

/** Downloads and checks a release, and leaves it beside this copy for installStagedUpdate(). */
export async function stageUpdate(version: string, get: Get, stop: AbortSignal): Promise<void> {
  staged = undefined
  const name = `OpenArc-${version}-${process.arch === 'arm64' || app.runningUnderARM64Translation ? 'Apple-Silicon' : 'Intel'}.dmg`
  const stalled = new AbortController()
  const signal = AbortSignal.any([stop, stalled.signal])
  const timer = setTimeout(() => stalled.abort(new Error('The update request timed out. Try again later.')), 60_000)
  const download = async (file: string): Promise<Response> => {
    const res = await get(`${HOMEPAGE}/releases/download/v${version}/${file}`, signal)
    if (!res.ok || !res.body) throw new Error('This release has no complete download yet. Try again later.')
    return res
  }
  const work = await mkdtemp(join(app.getPath('temp'), 'openarc-update-'))
  const volume = join(work, 'volume')
  const image = join(work, name)
  let mounted = false
  // Quitting ends this process before the cleanup below.
  const abandon = (): void => { spawn('/bin/sh', ['-c', 'hdiutil detach -quiet -force "$1"; rm -rf "$2"', 'sh', volume, work], { detached: true, stdio: 'ignore' }).unref() }
  app.once('quit', abandon)
  try {
    const sums = Buffer.from(await (await download('SHA256SUMS.txt')).arrayBuffer())
    const signature = Buffer.from(await (await download('SHA256SUMS.txt.sig')).text(), 'base64')
    // The signed names include the version, so an older release can't stand in for this one.
    if (!verify(null, sums, createPublicKey({ key: Buffer.from(updateKey.ed25519, 'base64'), format: 'der', type: 'spki' }), signature)) throw new Error('This release isn’t signed by OpenArc, so nothing was installed.')
    const expected = sums.toString('utf8').split('\n').map((line) => line.split('  ')).find(([, file]) => file === name)?.[0]
    if (!expected) throw new Error('This release has no download for your Mac.')

    const hash = createHash('sha256')
    const file = await open(image, 'wx', 0o600)
    try {
      for await (const chunk of (await download(name)).body as unknown as AsyncIterable<Uint8Array>) {
        timer.refresh()
        hash.update(chunk)
        await file.writeFile(chunk)
      }
    } finally {
      await file.close()
    }
    clearTimeout(timer)
    if (hash.digest('hex') !== expected) throw new Error('The download doesn’t match its checksum, so nothing was installed.')

    await run('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-mountpoint', volume, image], { signal: stop })
    mounted = true
    await discard(next, previous)
    await run('/usr/bin/ditto', ['--noqtn', join(volume, 'OpenArc.app'), next], { signal: stop })
    await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', next], { signal: stop })
    const plist = async (key: string): Promise<string> => (await run('/usr/bin/plutil', ['-extract', key, 'raw', join(next, 'Contents/Info.plist')], { signal: stop })).stdout.trim()
    if ((await plist('CFBundleShortVersionString')) !== version || (await plist('CFBundleIdentifier')) !== 'com.openarc.browser') throw new Error('The download is not the expected version, so nothing was installed.')
    stop.throwIfAborted()
    staged = version
  } catch (err) {
    await discard(next).catch(() => undefined)
    throw signal.aborted ? signal.reason : err
  } finally {
    clearTimeout(timer)
    if (mounted) await run('/usr/bin/hdiutil', ['detach', '-quiet', '-force', volume]).catch(() => undefined)
    await rm(work, { recursive: true, force: true }).catch(() => undefined)
    app.off('quit', abandon)
  }
}

/** Runs as the last step of quitting, when every file is saved. A relaunch afterwards opens the new copy. */
export function installStagedUpdate(): void {
  if (!staged) return
  const version = staged
  staged = undefined
  try {
    renameSync(bundle, previous)
    try {
      renameSync(next, bundle)
    } catch (err) {
      renameSync(previous, bundle)
      throw err
    }
    // This process still runs from the old copy.
    spawn('/bin/sh', ['-c', 'while kill -0 "$1" 2>/dev/null; do sleep 0.2; done; rm -rf "$2"', 'sh', String(process.pid), previous], { detached: true, stdio: 'ignore' }).unref()
  } catch (err) {
    console.warn('Update could not replace the app', err instanceof Error ? err.message : err)
    if (existsSync(bundle)) writeFileSync(failure(), version)
  }
}
