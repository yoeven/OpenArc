import type { WebFrameMain } from 'electron'
import type { Tab } from '@shared/types'
import { uid } from './store'

type Media = NonNullable<Tab['media']>
type PrivateArtwork = { id: string; source: string; requested?: boolean; png?: string | null }
export type MediaTarget = { frameToken: string; resume: boolean; dismissed: boolean; artwork?: PrivateArtwork }

// The sidebar asks for an image only when it shows the mini player. Keep the remote
// URL in the page's media target so the private UI partition never fetches it.
export function preparePrivateArtwork(target: MediaTarget, media: Media): void {
  const url = media.artwork && URL.parse(media.artwork)
  if (!url || url.username || url.password || !/^https?:$/.test(url.protocol)) delete target.artwork
  else if (url.href !== target.artwork?.source) target.artwork = { id: uid(), source: url.href }
  media.artwork = target.artwork?.png ?? null
  if (target.artwork && target.artwork.png === undefined) media.artworkRequest = target.artwork.id
}

const select = `
  const elements = Array.from(document.querySelectorAll('video, audio'))
  const media = elements.find(e => !e.paused && !e.muted && e.volume > 0) || elements.find(e => !e.paused) || elements.find(e => !e.ended && e.currentTime > 0) || elements[0]
  const siteAction = (action, check) => !window.dispatchEvent(new CustomEvent('openarc-media-action', { detail: { action, check }, cancelable: true }))
`

const inspect = `(() => {
  ${select}
  if (!media) return null
  const md = navigator.mediaSession?.metadata
  return {
    title: (md?.title || document.title).slice(0, 512),
    artist: (md?.artist || location.hostname.replace(/^www\\./, '')).slice(0, 512),
    artwork: md?.artwork?.at(-1)?.src ?? null,
    playing: !media.paused && !media.ended,
    ended: media.ended,
    silent: media.muted || media.volume === 0,
    hasVideo: media.videoWidth > 0,
    pending: media.videoWidth === 0 && !media.paused,
    next: siteAction('nexttrack', true) || !!document.querySelector('.ytp-next-button:not([disabled])'),
    previous: siteAction('previoustrack', true)
  }
})()`

export async function readPlayback(frame: WebFrameMain): Promise<(Media & { pending: boolean; ended: boolean; silent: boolean }) | null> {
  const info = await frame.executeJavaScript(inspect, false).catch(() => null) as Record<string, unknown> | null
  if (!info || typeof info.title !== 'string' || typeof info.artist !== 'string' || typeof info.playing !== 'boolean') return null
  const artwork = typeof info.artwork === 'string' && info.artwork.length <= 8192 && /^https?:\/\//i.test(info.artwork) ? info.artwork : null
  return {
    title: info.title.slice(0, 512), artist: info.artist.slice(0, 512), artwork,
    playing: info.playing, ended: info.ended === true, silent: info.silent === true, hasVideo: info.hasVideo === true, pending: info.pending === true,
    next: info.next === true, previous: info.previous === true
  }
}

const commands = {
  play: `if (!siteAction('play', false)) media?.play().catch(() => {})`,
  pause: `if (!siteAction('pause', false)) media?.pause()`,
  next: `if (!siteAction('nexttrack', false)) document.querySelector('.ytp-next-button:not([disabled])')?.click()`,
  previous: `siteAction('previoustrack', false)`
}

export async function controlPlayback(frame: WebFrameMain, command: keyof typeof commands): Promise<void> {
  if (!Object.hasOwn(commands, command)) return
  await frame.executeJavaScript(`(() => { ${select}\n${commands[command]} })()`, command === 'play').catch(() => undefined)
}
