import { app, dialog, shell, type BaseWindow, type Session, type MessageBoxOptions, type NativeImage } from 'electron'
import type { BigIntStats } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { googleThreat } from './threatProtection'
import { listedDomain, loadThreatList } from './threatList'
import { nativeWindows } from './nativeWindows'

// Unknown types, archives, scripts, links and installers all require a separate decision.
const documentName = /\.(?:txt|text|md|csv|tsv|json|log|pdf|docx|xlsx|pptx|pages|numbers|key|rtf|png|jpe?g|gif|webp|heic|heif|avif|bmp|tiff?|ico|mp3|m4a|wav|flac|aac|ogg|oga|opus|mp4|mov|m4v|webm|mkv|avi|wmv|ogv)$/i
const activeMime = /^(?:text\/(?:html|javascript|ecmascript|x-(?:shellscript|python|ruby|perl))|image\/svg\+xml|application\/(?:xhtml\+xml|(?:x-)?(?:javascript|ecmascript|executable|sh|shellscript|python|apple-diskimage|apple-aspen-config|msdownload|msdos-program|java-archive|mach-binary|xar)|vnd\.microsoft\.portable-executable))$/i
const displayName = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '�')

export function downloadQuarantine(path: string, install: boolean): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    if (!nativeWindows()?.downloadQuarantine?.(path, install, resolve)) resolve(false)
  }).catch(() => false)
}

async function unchanged(path: string, file: BigIntStats): Promise<boolean> {
  const current = await lstat(path, { bigint: true }).catch(() => null)
  return !!current?.isFile() && current.dev === file.dev && current.ino === file.ino && current.ctimeNs === file.ctimeNs && current.size === file.size
}

export async function downloadDragIcon(path: string): Promise<NativeImage | null> {
  const file = await lstat(path, { bigint: true }).catch(() => null)
  if (!file?.isFile()) return null
  const icon = await app.getFileIcon(path).catch(() => null)
  return icon && !icon.isEmpty() && await unchanged(path, file) ? icon : null
}

interface OpenRequest {
  session?: Session
  url: string
  mimeType: string
  extension?: string
  owner?: BaseWindow
  current(): boolean
}

const cancelled = 'Opening the download was cancelled'
let prompting = false

export async function openDownload(path: string, request: OpenRequest): Promise<string> {
  // Inspect the file after any pending startup read. Its mode or identity may have changed.
  if (!request.current()) return cancelled
  await loadThreatList()
  const reported = listedDomain(request.url)
  const google = !reported && request.session && await googleThreat(request.session, request.url)
  const file = isAbsolute(path) && await lstat(path, { bigint: true }).catch(() => null)
  if (!file || !file.isFile()) return 'Download is missing or is not a regular file'
  if (!request.current()) return cancelled
  const name = basename(path)
  const { extension, owner } = request
  if (reported || google || extension || (file.mode & 0o111n) || !documentName.test(name) || activeMime.test(request.mimeType.split(';', 1)[0].trim()) || displayName(name) !== name) {
    const marked = process.platform !== 'darwin' || await downloadQuarantine(path, false)
    if (prompting || !request.current()) return cancelled
    const origin = URL.parse(request.url)?.origin
    const source = origin && /^https?:\/\//.test(origin) ? '\nFrom ' + origin : ''
    const sourceWarning = google ? 'Google Safe Browsing reports this address may be dangerous. Google cannot guarantee these warnings are accurate or complete.\nAdvisory provided by Google\n\n' : reported ? 'The download came from a domain reported for threats such as phishing or malware. ' : ''
    const warning = marked ? '' : 'OpenArc couldn’t verify the macOS quarantine marker. '
    const options: MessageBoxOptions = {
      type: 'warning',
      message: extension ? `Allow ${displayName(extension)} to open this download?` : 'Open this download?',
      detail: `${displayName(name)}${source}\n\n${sourceWarning}${warning}Only open this file if you trust its source. It may run software or change settings on your Mac.`,
      buttons: google ? ['Cancel', 'Open', 'Google advisory', 'About malware'] : ['Cancel', 'Open'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    }
    prompting = true
    try {
      const { response } = await (owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options))
      if (google && (response === 2 || response === 3)) {
        await shell.openExternal(response === 2 ? 'https://developers.google.com/safe-browsing/v4/advisory' : 'https://developers.google.com/search/docs/monitor-debug/security/malware').catch(() => undefined)
      }
      if (response !== 1) return cancelled
    } finally {
      prompting = false
    }
    if (!(await unchanged(path, file))) {
      return 'The download changed while waiting for confirmation. Check the file and try again.'
    }
    if (!request.current()) return cancelled
  }
  return shell.openPath(path)
}
