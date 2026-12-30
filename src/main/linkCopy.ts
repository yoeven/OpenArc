import { toUSVString } from 'node:util'
import { clipboard } from 'electron'
import { pageLink } from '@shared/urls'
import type { BrowserWindowController } from './windows'

export { pageLink }

const pending = new WeakMap<BrowserWindowController, symbol>()

/** Await the asynchronous clipboard commit. A late result must not replace a newer copy. */
export async function copyText(win: BrowserWindowController | null, text: string, message?: string, copiedUrl?: string): Promise<void> {
  const request = Symbol()
  const profile = win?.state?.profileId
  if (win) pending.set(win, request)
  try {
    await clipboard.writeText(text)
  } catch {
    message = 'Couldn’t copy to clipboard'
    copiedUrl = undefined
  }
  if (!win || pending.get(win) !== request) return
  pending.delete(win)
  if (message && !win.win.isDestroyed() && win.state?.profileId === profile) win.toast(message, copiedUrl)
}

export function markdownLink(title: string, url: string): string {
  // A backslash can undo the escape on a following bracket. Escape both in a single pass.
  const label = toUSVString(title).replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[\\[\]*_<>~\x60]|&(?=#?\w+;)/g, '\\$&')
  const destination = toUSVString(url).replace(/[\\()]/g, '\\$&').replace(/&(?=#?\w+;)/g, '&amp;').replace(/[\s<>]/g, encodeURIComponent)
  return '[' + label + '](' + destination + ')'
}

/** Chromium retains the fragment route and other directives when replacing an existing highlight. */
export function highlightLink(url: string, selection: string, kind: 'quote' | 'highlight'): string {
  const words = toUSVString(selection).replace(/\s+/g, ' ').trim().split(' ')
  const encode = (text: string): string => encodeURIComponent(text).replace(/-/g, '%2D')
  const length = kind === 'quote' ? 5 : 4
  const value = words.length > (kind === 'quote' ? 12 : 8)
    ? encode(words.slice(0, length).join(' ')) + ',' + encode(words.slice(-length).join(' '))
    : encode(words.join(' '))
  const link = pageLink(url)
  const hash = link.indexOf('#')
  const separator = hash < 0 ? -1 : link.indexOf(':~:', hash)
  const base = separator < 0 ? link : link.slice(0, separator)
  const directives = separator < 0 ? [] : link.slice(separator + 3).split('&').filter(x => x && !x.startsWith('text='))
  directives.push('text=' + value)
  return base + (hash < 0 ? '#' : '') + ':~:' + directives.join('&')
}

export function linkAddress(link: string): string {
  if (!/^mailto:/i.test(link)) return link
  const address = link.slice(7).split(/[?#]/, 1)[0]
  try {
    return decodeURIComponent(address).replace(/[\u0000-\u001f\u007f]/g, '')
  } catch {
    return address
  }
}
