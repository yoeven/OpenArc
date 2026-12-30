import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ActionPayload, ActionResult } from '@shared/actions'
import { externalProtocol } from '@shared/urls'

type Entry = { scheme: string; origin: string; template?: string }
type State = { enabled: boolean; entries: Entry[] }

// Blink's protocol safelist, minus schemes blocked by the browser (e.g. nntp).
const allowed = new Set('bitcoin cabal dat did doi dweb ethereum geo hyper im ipfs ipns irc ircs magnet mailto matrix mms news openpgp4fpr sip sms smsto ssb ssh tel urn webcal wtai xmpp'.split(' '))
const maxEntries = 128

function valid(entry: Entry): boolean {
  if (!entry || typeof entry.scheme !== 'string' || typeof entry.origin !== 'string') return false
  const { scheme, origin, template } = entry
  if (scheme.length > 64 || (!allowed.has(scheme) && !/^web\+[a-z]+$/.test(scheme))) return false
  const site = URL.parse(origin)
  if (!site || site.origin !== origin || origin.length > 512) return false
  if (site.protocol !== 'https:' && !(site.protocol === 'http:' && /^(?:(?:.*\.)?localhost\.?|127(?:\.\d+){3}|\[::1\])$/.test(site.hostname))) return false
  if (template === undefined) return true
  if (typeof template !== 'string' || template.length > 8192 || !template.includes('%s')) return false
  const target = URL.parse(template)
  return !!target && target.origin === origin && target.protocol === site.protocol && !target.username && !target.password && target.href === template
}

/** Only persistent browser sessions own a registry. Never persist a link's payload here. */
export class WebProtocols {
  private state: State = { enabled: true, entries: [] }

  constructor(private file: string) {
    try {
      if (!existsSync(file)) return
      const info = lstatSync(file)
      if (!info.isFile() || info.size > 2 * 1024 * 1024) throw Error()
      const { entries, enabled }: State = JSON.parse(readFileSync(file, 'utf8'))
      if (typeof enabled !== 'boolean' || !Array.isArray(entries) || entries.length > maxEntries || !entries.every(valid)) throw Error()
      const active = entries.filter(e => e.template)
      if (new Set(active.map(e => e.scheme)).size !== active.length) throw Error()
      this.state = { enabled, entries }
    } catch {
      this.state.enabled = false
      console.warn('Unable to read web protocol handlers')
    }
  }

  private save(next: State): void {
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = this.file + '.' + randomUUID()
    try {
      writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
      renameSync(temp, this.file)
    } catch (error) {
      rmSync(temp, { force: true })
      throw error
    }
    this.state = next
  }

  reset(matches: (origin: string) => boolean = () => true): void {
    const entries = this.state.entries.filter(e => !matches(e.origin))
    // Invalidate outstanding prompts even when the user clears an otherwise empty list.
    if (entries.length === this.state.entries.length) this.state = { ...this.state }
    else this.save({ ...this.state, entries })
  }

  settings(change: ActionPayload<'browser.webProtocols'>): ActionResult<'browser.webProtocols'> {
    if (change.action === 'toggle' && typeof change.enabled === 'boolean' && this.state.enabled !== change.enabled) this.save({ ...this.state, enabled: change.enabled })
    if (change.action === 'remove') {
      const entries = this.state.entries.filter(e => e.origin !== change.origin || e.scheme !== change.scheme || !e.template !== change.blocked)
      if (entries.length !== this.state.entries.length) this.save({ ...this.state, entries })
    }
    return { enabled: this.state.enabled, entries: this.state.entries.map(({ origin, scheme, template }) => ({ origin, scheme, blocked: !template })) }
  }

  request(origin: string, scheme: string, template: string, remove: boolean): { previousOrigin?: string; answer: (allow: boolean) => void } | undefined {
    if (typeof template !== 'string' || typeof remove !== 'boolean' || !valid({ origin, scheme, template })) return
    const state = this.state
    const active = state.entries.find(e => e.scheme === scheme && e.template)
    if (remove) {
      if (active?.template === template && active.origin === origin) this.save({ ...state, entries: state.entries.filter(e => e !== active) })
      return
    }
    if (!state.enabled || active?.template === template || state.entries.some(e => !e.template && e.origin === origin && e.scheme === scheme)) return
    if (state.entries.length >= maxEntries && !active) return
    return {
      previousOrigin: active?.origin,
      answer: allow => {
        // A settings edit, reset or another window's answer invalidates this consent.
        if (this.state !== state) return
        const entries = state.entries.filter(e => !allow || e !== active)
        if (entries.length >= maxEntries) return
        entries.push(allow ? { origin, scheme, template } : { origin, scheme })
        this.save({ ...state, entries })
      }
    }
  }

  destination(value: string): string | undefined {
    if (!this.state.enabled) return
    const scheme = externalProtocol(value)
    if (!scheme) return
    const entry = this.state.entries.find(e => e.scheme === scheme && e.template)
    if (!entry?.template || !valid(entry)) return
    const payload = encodeURIComponent(new URL(value).href).replace(/[!'()*]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase())
    const target = URL.parse(entry.template.replace('%s', payload))
    if (target?.origin === entry.origin && !target.username && !target.password) return target.href
  }
}
