import { app, ipcMain, systemPreferences, type WebContents, type WebContentsView, type WebFrameMain } from 'electron'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ADDRESS_FIELDS, cardLabel, cardNetwork, validCardNumber, type AddressField, type AutofillAddress, type AutofillCard, type AutofillField, type AutofillPopup, type AutofillSaveOffer, type AutofillSuggestion } from '@shared/autofill'
import type { Rect } from '@shared/types'
import { patternTest } from './extapi/core'
import { overrideListeners, sessionOverrides } from './browserSettings'
import { store, uid } from './store'
import { tabs } from './tabs'
import { confirmLogin, proposedLogin, unlockLogins } from './passwordManager'
import { KEYCHAIN_HELP, KEYCHAIN_LOCKED, fillSelectedPassword, hasPasswordVault, siteOrigin } from './passwordVault'
import { decrypt, encrypt, oneAtATime } from './secrets'
import { isolatedTestVault } from './vaultIsolation'
import { windows, type BrowserWindowController } from './windows'

/**
 * Autofill of addresses and payment cards, which Electron has none of (Chromium's lives in the browser layer).
 *
 * The page half (src/preload/autofill.ts, in every frame) works out what each form field is for, by its
 * `autocomplete` attribute and then by Chromium's own table of field names, and tells this side when one is focused,
 * typed in or sent. This side keeps what is saved (autofill.json in the user data folder; card numbers sealed with
 * the keychain through safeStorage and never given to a renderer but to fill the form the user picked them for),
 * shows the list under the field (a HUD view, which takes no focus from the page) and offers to save what a form held.
 */

// ---------------------------------------------------------------------------
// What is saved
// ---------------------------------------------------------------------------

interface StoredCard extends AutofillCard {
  /** Legacy plaintext is re-encrypted on the next vault write. */
  number: string
  encrypted: boolean
}
interface Vault {
  addresses: AutofillAddress[]
  cards: StoredCard[]
}

let cache: Vault | null = null
const vaultPath = (): string => join(app.getPath('userData'), 'autofill.json')

function vault(): Vault {
  if (cache) return cache
  cache = { addresses: [], cards: [] }
  const file = vaultPath()
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (!Array.isArray(parsed?.addresses) || !Array.isArray(parsed?.cards)) throw new Error('Invalid autofill data')
      cache = parsed
    }
  } catch {
    // Start empty, but keep the damaged file. The next save would replace it.
    try { renameSync(file, file + '.invalid-' + Date.now()) } catch {}
  }
  return cache!
}

// Every change to the vault takes its turn, so none is based on data another is about to replace.
const inTurn = oneAtATime()

/** Only within a turn. */
async function saveVault(next: Vault): Promise<void> {
  const file = vaultPath()
  for (const card of next.cards) if (!card.encrypted) Object.assign(card, await seal(card.number))
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(`${file}.tmp`, JSON.stringify(next, null, 2), { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
  cache = next
}

async function seal(digits: string): Promise<{ number: string; encrypted: boolean }> {
  const sealed = !isolatedTestVault && await encrypt(digits).catch(() => undefined)
  if (!sealed) throw new Error('Keychain access is required to save payment cards. ' + KEYCHAIN_HELP)
  return { number: sealed.toString('base64'), encrypted: true }
}

async function unseal(card: StoredCard): Promise<string> {
  if (isolatedTestVault) return ''
  try {
    if (!card.encrypted) await inTurn(() => saveVault(vault()))
    return await decrypt(Buffer.from(card.number, 'base64'))
  } catch {
    return ''
  }
}
const publicCard = ({ number: _number, encrypted: _encrypted, ...card }: StoredCard): AutofillCard => card
const byUse = <T extends { useCount: number; lastUsedAt: number | null; createdAt: number }>(a: T, b: T): number => b.useCount - a.useCount || (b.lastUsedAt ?? b.createdAt) - (a.lastUsedAt ?? a.createdAt)

/** Delete only this profile's entries without decrypting or migrating anyone else's cards. */
export const removeProfileAutofill = (profileId: string): Promise<void> => inTurn(() => removeAutofill(profileId))

function removeAutofill(profileId: string): void {
  const file = vaultPath()
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error('Invalid autofill file')
  const current: Vault = stat ? JSON.parse(readFileSync(file, 'utf8')) : cache ?? { addresses: [], cards: [] }
  if (!Array.isArray(current?.addresses) || !Array.isArray(current?.cards)) throw new Error('Invalid autofill data')
  const addresses = current.addresses.filter(a => a.profileId !== profileId)
  const cards = current.cards.filter(c => c.profileId !== profileId)
  const next = { ...current, addresses, cards }
  // Copies of a damaged vault keep every profile's entries, and cannot be edited.
  for (const name of readdirSync(dirname(file))) if (/^autofill\.json\.invalid-\d+$/.test(name)) unlinkSync(join(dirname(file), name))
  if (addresses.length !== current.addresses.length || cards.length !== current.cards.length) {
    const tmp = file + '.' + uid() + '.tmp'
    writeFileSync(tmp, JSON.stringify(next, null, 2), { flag: 'wx', mode: 0o600 })
    try {
      renameSync(tmp, file)
    } catch (err) {
      unlinkSync(tmp)
      throw err
    }
  }
  cache = next
  for (const [win, list] of saves) {
    for (let i = list.length - 1; i > 0; i--) if (list[i].profileId === profileId) list.splice(i, 1)
    if (list[0]?.profileId === profileId) respondToAutofillSave(win, list[0].offer.requestId, false)
  }
}

export function listAddresses(profileId: string): AutofillAddress[] {
  return vault().addresses.filter((a) => a.profileId === profileId).sort(byUse)
}
export function listCards(profileId: string): AutofillCard[] {
  return vault().cards.filter((c) => c.profileId === profileId).sort(byUse).map(publicCard)
}

type AddressInput = Partial<AutofillAddress> & { profileId: string }
const clean = (value: unknown, max = 200): string => (typeof value === 'string' ? value.trim().slice(0, max) : '')

export const saveAddress = (input: AddressInput): Promise<AutofillAddress> => inTurn(async () => {
  const v = vault()
  const known = input.id ? v.addresses.find((a) => a.id === input.id) : undefined
  const address: AutofillAddress = {
    id: known?.id ?? uid(),
    profileId: known?.profileId ?? input.profileId,
    name: clean(input.name),
    organization: clean(input.organization),
    street: clean(input.street, 500).split('\n').map((line) => line.trim()).filter(Boolean).join('\n'),
    city: clean(input.city),
    state: clean(input.state),
    zip: clean(input.zip, 20),
    country: clean(input.country, 2).toUpperCase(),
    phone: clean(input.phone, 40),
    email: clean(input.email),
    createdAt: known?.createdAt ?? Date.now(),
    lastUsedAt: known?.lastUsedAt ?? null,
    useCount: known?.useCount ?? 0
  }
  await saveVault({ ...v, addresses: [...v.addresses.filter((a) => a.id !== address.id), address] })
  return address
})

export const deleteAddress = (id: string): Promise<void> => inTurn(() => saveVault({ ...vault(), addresses: vault().addresses.filter((a) => a.id !== id) }))

interface CardInput {
  id?: string
  profileId: string
  name?: string
  /** Left out when editing a card whose number stays. */
  number?: string
  expMonth?: number
  expYear?: number
  nickname?: string
}

/** Saves a card; throws Chrome's words for a number or a date that cannot be one. */
export const saveCard = (input: CardInput): Promise<AutofillCard> => inTurn(async () => {
  const v = vault()
  const known = input.id ? v.cards.find((c) => c.id === input.id) : undefined
  const digits = (input.number ?? '').replace(/[\s-]/g, '')
  if (!known || digits) {
    if (!validCardNumber(digits)) throw new Error('Invalid card number')
  }
  const month = Number(input.expMonth)
  const year = Number(input.expYear) < 100 ? 2000 + Number(input.expYear) : Number(input.expYear)
  if (!(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) throw new Error('Invalid expiration date')
  const now = new Date()
  if (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1)) throw new Error('Your card is expired')
  const card: StoredCard = {
    id: known?.id ?? uid(),
    profileId: known?.profileId ?? input.profileId,
    name: clean(input.name),
    last4: digits ? digits.slice(-4) : known!.last4,
    network: digits ? cardNetwork(digits) : known!.network,
    expMonth: month,
    expYear: year,
    nickname: clean(input.nickname, 25),
    createdAt: known?.createdAt ?? Date.now(),
    lastUsedAt: known?.lastUsedAt ?? null,
    useCount: known?.useCount ?? 0,
    ...(digits ? await seal(digits) : { number: known!.number, encrypted: known!.encrypted })
  }
  await saveVault({ ...v, cards: [...v.cards.filter((c) => c.id !== card.id), card] })
  return publicCard(card)
})

export const deleteCard = (id: string): Promise<void> => inTurn(() => saveVault({ ...vault(), cards: vault().cards.filter((c) => c.id !== id) }))

const used = (kind: 'address' | 'card', id: string): Promise<void> => inTurn(async () => {
  const entry = kind === 'address' ? vault().addresses.find((a) => a.id === id) : vault().cards.find((c) => c.id === id)
  if (!entry) return
  entry.useCount += 1
  entry.lastUsedAt = Date.now()
  await saveVault(vault())
})

// ---------------------------------------------------------------------------
// What goes into which field
// ---------------------------------------------------------------------------

/** Each field kind with the ways its value may be written: the first is what a text field gets, any may match a <select>. */
type Values = Partial<Record<AutofillField, string[]>>

const US_STATES: Record<string, string> = {
  AL: 'Alabama', AK: 'Alaska', AZ: 'Arizona', AR: 'Arkansas', CA: 'California', CO: 'Colorado', CT: 'Connecticut', DE: 'Delaware', DC: 'District of Columbia', FL: 'Florida', GA: 'Georgia', HI: 'Hawaii', ID: 'Idaho', IL: 'Illinois',
  IN: 'Indiana', IA: 'Iowa', KS: 'Kansas', KY: 'Kentucky', LA: 'Louisiana', ME: 'Maine', MD: 'Maryland', MA: 'Massachusetts', MI: 'Michigan', MN: 'Minnesota', MS: 'Mississippi', MO: 'Missouri', MT: 'Montana', NE: 'Nebraska', NV: 'Nevada',
  NH: 'New Hampshire', NJ: 'New Jersey', NM: 'New Mexico', NY: 'New York', NC: 'North Carolina', ND: 'North Dakota', OH: 'Ohio', OK: 'Oklahoma', OR: 'Oregon', PA: 'Pennsylvania', RI: 'Rhode Island', SC: 'South Carolina', SD: 'South Dakota',
  TN: 'Tennessee', TX: 'Texas', UT: 'Utah', VT: 'Vermont', VA: 'Virginia', WA: 'Washington', WV: 'West Virginia', WI: 'Wisconsin', WY: 'Wyoming'
}
const COUNTRY_ALIASES: Record<string, string[]> = { US: ['USA', 'United States of America', 'U.S.A.', 'America'], GB: ['UK', 'United Kingdom', 'Great Britain', 'GBR'], AE: ['UAE'], KR: ['South Korea', 'Korea'], RU: ['Russia'] }
const regionNames = new Intl.DisplayNames(['en'], { type: 'region' })
const countryName = (code: string): string => {
  try {
    return (code && regionNames.of(code)) || code
  } catch {
    return code
  }
}
let countryCodes: Map<string, string> | null = null
/** A country as a form gave it ("Germany", "DE", "deu") to its two-letter code; '' when it is not known. */
function countryCode(text: string): string {
  const wanted = text.trim().toLowerCase()
  if (!wanted) return ''
  if (!countryCodes) {
    countryCodes = new Map()
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b)
        const name = countryName(code)
        if (name !== code) countryCodes.set(name.toLowerCase(), code)
      }
    }
    for (const [code, names] of Object.entries(COUNTRY_ALIASES)) for (const name of names) countryCodes.set(name.toLowerCase(), code)
  }
  if (/^[a-z]{2}$/.test(wanted) && countryName(wanted.toUpperCase()) !== wanted.toUpperCase()) return wanted.toUpperCase()
  return countryCodes.get(wanted) ?? ''
}

function nameParts(full: string): { given: string; middle: string; family: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean)
  return { given: parts[0] ?? '', middle: parts.slice(1, -1).join(' '), family: parts.length > 1 ? parts[parts.length - 1] : '' }
}

function addressValues(a: AutofillAddress): Values {
  const { given, middle, family } = nameParts(a.name)
  const lines = a.street.split('\n')
  const stateOther = US_STATES[a.state.toUpperCase()] ?? Object.keys(US_STATES).find((code) => US_STATES[code].toLowerCase() === a.state.toLowerCase())
  const digits = a.phone.replace(/\D/g, '')
  const values: Values = {
    name: [a.name],
    'given-name': [given],
    'additional-name': [middle, middle.slice(0, 1)],
    'family-name': [family],
    organization: [a.organization],
    'street-address': [lines.join(', '), a.street],
    'address-line1': [lines[0] ?? ''],
    'address-line2': [lines[1] ?? ''],
    'address-line3': [lines.slice(2).join(', ')],
    'address-level2': [a.city],
    'address-level1': [a.state, ...(stateOther ? [stateOther] : [])],
    'postal-code': [a.zip],
    country: a.country ? [countryName(a.country), a.country, ...(COUNTRY_ALIASES[a.country] ?? [])] : [''],
    tel: [a.phone, digits, ...(digits.length === 11 && digits.startsWith('1') ? [digits.slice(1)] : [])],
    email: [a.email]
  }
  return values
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
function cardValues(card: StoredCard, number: string): Values {
  const { given, family } = nameParts(card.name)
  const mm = String(card.expMonth).padStart(2, '0')
  return {
    'cc-name': [card.name],
    'cc-given-name': [given],
    'cc-family-name': [family],
    'cc-number': [number],
    'cc-exp-month': [mm, String(card.expMonth), MONTHS[card.expMonth - 1], MONTHS[card.expMonth - 1].slice(0, 3)],
    'cc-exp-year': [String(card.expYear), String(card.expYear).slice(-2)]
  }
}

// ---------------------------------------------------------------------------
// Whether autofill may act for a page (the settings, and what extensions hold through chrome.privacy)
// ---------------------------------------------------------------------------

const AUTOFILL_TYPES: Record<'address' | 'card', string> = { address: 'contact_info', card: 'payments' }

function enabled(wc: WebContents, kind: AutofillPopup['kind'], saving = false): boolean {
  if (kind === 'password') {
    if (isolatedTestVault || !wc.session.isPersistent()) return false
    const settings = store.state.settings
    return (saving ? settings.passwordOffers : settings.passwordSuggestions) === true
  }
  const held = sessionOverrides(wc.session)
  const settings = store.state.settings
  if (held.autofill === false) return false
  if (!(kind === 'address' ? (held.autofillAddresses ?? settings.autofillAddresses) : (held.autofillCards ?? settings.autofillCards))) return false
  // chrome.privacy.services.autofillSettings: kinds of autofill an extension keeps off some sites.
  const url = wc.getURL()
  return !(held.autofillRules ?? []).some((rule) => (!rule.urlPattern || patternTest(rule.urlPattern)?.(url)) && (rule.blockedTypes ?? []).some((type) => type === 'all' || type === AUTOFILL_TYPES[kind]))
}

// ---------------------------------------------------------------------------
// The suggestion list
// ---------------------------------------------------------------------------

interface FieldInfo {
  kind: AutofillPopup['kind']
  loginToken?: string
  field: AutofillField
  /** What the field holds now; suggestions are those that begin with it. */
  value: string
  /** The field's box: in the page view when `top`, on the screen otherwise (a frame of another site knows only that). */
  rect: Rect
  top: boolean
}
interface Open {
  win: BrowserWindowController
  view: WebContentsView
  tabId: string
  profileId: string
  wcId: number
  frame: WebFrameMain
  frameUrl: string
  pageUrl: string
  kind: AutofillPopup['kind']
  loginToken?: string
  items: AutofillSuggestion[]
  selected: number
  loginExpiry?: NodeJS.Timeout
  loginChoices?: { id: string; username: string }[]
  loginInfo?: FieldInfo
}

let open: Open | null = null
let verifying: Open | null = null
let hiding: NodeJS.Timeout | null = null
const ROW = 48
const FOOTER = 41

function suggestions(profileId: string, info: FieldInfo, numbers?: Map<StoredCard, string>): AutofillSuggestion[] {
  const typed = info.value.trim().toLowerCase()
  const out: AutofillSuggestion[] = []
  const seen = new Set<string>()
  const add = (item: AutofillSuggestion, match: string): void => {
    if (!item.label || (typed && !match.toLowerCase().startsWith(typed))) return
    const key = `${item.label}\n${item.sublabel}`
    if (seen.has(key)) return
    seen.add(key)
    out.push(item)
  }
  if (info.kind === 'address') {
    for (const a of listAddresses(profileId)) {
      const label = addressValues(a)[info.field]?.[0] ?? ''
      const street = a.street.split('\n')[0]
      // The other line tells entries apart: the street under a name, the name under anything else.
      const sublabel = /name$/.test(info.field) ? street || a.city : label === a.name ? street : a.name
      add({ id: a.id, kind: 'address', label, sublabel }, label)
    }
  } else {
    for (const c of vault().cards.filter((card) => card.profileId === profileId).sort(byUse)) {
      const expiry = `Expires ${String(c.expMonth).padStart(2, '0')}/${String(c.expYear).slice(-2)}`
      if (info.field === 'cc-name' || info.field === 'cc-given-name' || info.field === 'cc-family-name') add({ id: c.id, kind: 'card', label: c.name, sublabel: cardLabel(c), network: c.network }, c.name)
      else add({ id: c.id, kind: 'card', label: cardLabel(c), sublabel: expiry, network: c.network }, typed && info.field === 'cc-number' ? numbers?.get(c) ?? '' : '')
    }
  }
  return out.slice(0, 6)
}

function popupOf(o: Open): AutofillPopup {
  return { kind: o.kind, items: o.items, selected: o.selected }
}

function hide(): void {
  if (hiding) clearTimeout(hiding)
  hiding = null
  const was = open
  open = null
  if (!was) return
  clearTimeout(was.loginExpiry)
  was.view.off('bounds-changed', hide)
  was.win.showAutofill(null)
  try {
    was.frame.send('autofill-popup', { open: false, selected: -1 })
  } catch {
    // The frame is gone.
  }
}

export function dismissFieldSuggestions(win: BrowserWindowController, tabId?: string): void {
  if (verifying?.win === win && (!tabId || verifying.tabId === tabId)) verifying = null
  if (open?.win === win && (!tabId || open.tabId === tabId)) hide()
}

function securePaymentFrame(wc: WebContents, frame: WebFrameMain | null): boolean {
  if (!frame || frame.detached || frame.top !== wc.mainFrame || tabs.tabForWebContents(wc)?.certError) return false
  for (let f: WebFrameMain | null = frame; f; f = f.parent) {
    const url = URL.parse(f.url)
    if (!url || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) return false
  }
  return true
}

function currentField(o: Open): boolean {
  if (tabs.view(o.tabId) !== o.view || !o.view.getVisible()) return false
  const wc = o.view.webContents
  if (wc.isDestroyed() || wc.id !== o.wcId || o.frame.isDestroyed() || o.frame.detached || o.frame.top !== wc.mainFrame) return false
  if (wc.getURL() !== o.pageUrl || o.frame.url !== o.frameUrl || tabs.get(o.tabId)?.profileId !== o.profileId) return false
  if (windows.forTab(o.tabId) !== o.win || !o.win.canPromptFor(o.tabId) || o.win.focusedTabId() !== o.tabId) return false
  const overlay = o.win.overlayKind()
  if (overlay && overlay !== 'peek') return false
  if (o.kind === 'password' && (!o.loginToken || o.win.kind !== 'main' || !o.win.win.isFocused() || wc.mainFrame !== o.frame ||
    !o.frame.origin || o.frame.origin !== siteOrigin(o.pageUrl) || tabs.get(o.tabId)?.certError)) return false
  return enabled(wc, o.kind) && (o.kind !== 'card' || securePaymentFrame(wc, o.frame))
}

/** The field waiting for card numbers to be decrypted. */
let asking: { wcId: number; frame: WebFrameMain } | null = null

/** What was typed is compared with whole card numbers. The answer is dropped if the field was left or changed meanwhile. */
async function showCards(wc: WebContents, frame: WebFrameMain, info: FieldInfo): Promise<void> {
  const profileId = tabs.tabForWebContents(wc)?.profileId
  if (!info.value.trim() || info.field !== 'cc-number' || !enabled(wc, 'card') || !securePaymentFrame(wc, frame)) return show(wc, frame, info)
  const request = asking = { wcId: wc.id, frame }
  const cards = vault().cards.filter((card) => card.profileId === profileId)
  const numbers = new Map(await Promise.all(cards.map(async (card) => [card, await unseal(card)] as const)))
  if (asking !== request) return
  asking = null
  if (!wc.isDestroyed()) show(wc, frame, info, undefined, numbers)
}

function show(wc: WebContents, frame: WebFrameMain, info: FieldInfo, choices?: Open['loginChoices'], numbers?: Map<StoredCard, string>): void {
  if (verifying?.frame === frame) verifying = null
  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  const view = tab && tabs.view(tab.id)
  if (!tab || !win || !view || frame.isDestroyed() || frame.detached) return
  const next: Open = { win, view, tabId: tab.id, profileId: tab.profileId, wcId: wc.id, frame, frameUrl: frame.url, pageUrl: wc.getURL(), kind: info.kind, items: [], selected: -1, loginToken: info.loginToken }
  if (!currentField(next)) {
    if (open?.frame === frame) hide()
    return
  }
  if (info.kind === 'password') {
    if (!choices && !hasPasswordVault(tab.profileId)) return hide()
    next.loginInfo = info
    next.loginChoices = choices
    const sublabel = new URL(frame.origin).host
    next.items = choices ? choices.map(({ id, username }) => ({
      id, kind: 'password', label: username.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 150) || 'No username', sublabel
    })) : [{ id: 'unlock', kind: 'password', label: 'Unlock saved passwords', sublabel }]
  } else next.items = suggestions(tab.profileId, info, numbers)
  if (!next.items.length) return hide()
  // Where the field is in the window: a frame of the page's own site knows its place in the page view, any other only on the screen.
  const pane = view.getBounds()
  const content = win.win.getContentBounds()
  const field = info.top ? { ...info.rect, x: pane.x + info.rect.x, y: pane.y + info.rect.y } : { ...info.rect, x: info.rect.x - content.x, y: info.rect.y - content.y }
  if (!Object.values(field).every(Number.isFinite) || field.width <= 0 || field.height <= 0) return hide()
  // A frame that could not tell where it is (no press in it yet) would put the list somewhere else: better none.
  if (!info.top && (field.x < pane.x - 2 || field.y < pane.y - 2)) return hide()
  // The native list sits above the sidebar, Space buttons and adjacent panes.
  const left = Math.max(pane.x, 4)
  const right = Math.min(pane.x + pane.width, content.width - 4)
  const top = Math.max(pane.y, 0)
  const bottom = Math.min(pane.y + pane.height, content.height)
  if (left >= right || field.x >= right || field.x + field.width <= left || field.y >= bottom || field.y + field.height <= top) return hide()
  const width = Math.min(right - left, Math.round(Math.min(Math.max(field.width, 260), 420)))
  const below = field.y + field.height + 2
  const rows = Math.floor((Math.max(bottom - below, field.y - 2 - top) - FOOTER - 10) / ROW)
  if (rows < 1) return hide()
  next.items = next.items.slice(0, rows)
  const height = next.items.length * ROW + FOOTER + 10
  const rect = { x: Math.max(left, Math.min(field.x, right - width)), y: below + height > bottom ? field.y - height - 2 : below, width, height }
  if (hiding) clearTimeout(hiding)
  hiding = null
  if (open && open.frame !== frame) hide()
  clearTimeout(open?.loginExpiry)
  if (next.kind === 'password') next.loginExpiry = setTimeout(() => {
    if (open === next) hide()
  }, 30000)
  if (!open) view.once('bounds-changed', hide)
  verifying = null
  open = next
  win.showAutofill(rect, popupOf(open))
  frame.send('autofill-popup', { open: true, selected: -1 })
}

function select(index: number): void {
  if (!open) return
  if (!currentField(open) || (index !== -1 && !open.items[index])) return hide()
  open.selected = index
  open.win.showAutofill(undefined, popupOf(open))
  // Never send the values of a line that is only looked at: whatever shows in a field, the page can read.
  try {
    open.frame.send('autofill-popup', { open: true, selected: index })
  } catch {
    hide()
  }
}

async function pickLogin(o: Open, index: number): Promise<void> {
  if (!o.loginToken || !o.loginInfo || !currentField(o)) return
  const origin = o.frame.origin
  const wc = o.view.webContents
  const info = o.loginInfo
  try {
    if (!o.loginChoices) {
      verifying = o
      const live = () => verifying === o && currentField(o)
      const choices = await unlockLogins(o.profileId, origin, live)
      if (!choices || !live()) return
      wc.focus()
      if (!choices.length) return o.win.toast('No saved passwords for this site')
      show(wc, o.frame, info, choices)
      return
    }
    const selected = o.loginChoices[index]
    if (!selected || selected.id !== o.items[index]?.id) return
    verifying = o
    await fillSelectedPassword(o.profileId, selected.id, origin, value => {
      if (verifying !== o || !currentField(o)) return
      wc.focus()
      o.frame.send('openarc-fill-password', origin, value, selected.username, o.loginToken)
    })
  } catch {
    if (currentField(o)) o.win.toast(KEYCHAIN_LOCKED)
  } finally {
    if (verifying === o) verifying = null
  }
}

async function pick(index: number): Promise<void> {
  const o = open
  const item = o?.items[index]
  if (!o || !item) return
  hide()
  if (!currentField(o)) return
  if (item.kind === 'password') return pickLogin(o, index)
  let values: Values | null = null
  if (item.kind === 'address') {
    const a = vault().addresses.find((x) => x.id === item.id && x.profileId === o.profileId)
    values = a ? addressValues(a) : null
  } else {
    const c = vault().cards.find((x) => x.id === item.id && x.profileId === o.profileId)
    if (!c || isolatedTestVault) return
    // Chrome's "Always verify when using autofill": the Mac's own check before a card leaves the keychain.
    const auth = store.state.settings.autofillCardAuth
    if (auth && (process.platform !== 'darwin' || !systemPreferences.canPromptTouchID())) return
    // Verification covers only the original form and the version of the card the user chose.
    const live = (): boolean => verifying === o && currentField(o) && vault().cards.includes(c)
    verifying = o
    try {
      if (auth) await systemPreferences.promptTouchID('fill in your payment card')
      if (!live()) return
      const number = await unseal(c)
      if (!live()) return
      if (!number) return o.win.toast(KEYCHAIN_LOCKED)
      values = cardValues(c, number)
    } catch {
      return
    } finally {
      if (verifying === o) verifying = null
    }
  }
  if (!values) return
  try {
    o.frame.send('autofill-fill', values)
  } catch {
    return
  }
  // The form is filled already. A count that can't be saved is no reason to bother anyone.
  if (o.win.kind !== 'incognito') void used(item.kind, item.id).catch(() => undefined)
  // A click on the list took the focus from the page; the field gets it back.
  const wc = tabs.view(o.tabId)?.webContents
  if (wc && !wc.isDestroyed()) wc.focus()
}

/** From the list itself (the HUD view): a line pressed or hovered, or the footer. */
export function autofillPick(win: BrowserWindowController, index: number): void {
  if (open?.win === win) void pick(index)
}
export function autofillHover(win: BrowserWindowController, index: number): void {
  if (open?.win === win && open.selected !== index) select(index)
}
export function autofillManage(win: BrowserWindowController): void {
  if (open?.win !== win) return
  const field = open
  hide()
  if (currentField(field)) void win.newTab({ url: `openarc://browser-settings/autofill/${field.kind === 'password' ? '' : field.kind === 'card' ? 'payments' : 'addresses'}` })
}

// ---------------------------------------------------------------------------
// Offers to save what a form held
// ---------------------------------------------------------------------------

interface PendingSave {
  offer: AutofillSaveOffer
  tabId: string
  profileId: string
  wcId: number
  origin?: string
  submittedAt?: number
  redirected?: boolean
  apply(): void | Promise<void>
}
// Signing in often ends on another host. An offer survives only the redirects that follow the form.
const LOGIN_REDIRECT_MS = 10000
const saves = new Map<BrowserWindowController, PendingSave[]>()
const MAX_SECTIONS = 6

const same = (a: string, b: string): boolean => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ')

function addressFrom(values: Record<string, string>): Omit<AutofillAddress, 'id' | 'profileId' | 'createdAt' | 'lastUsedAt' | 'useCount'> {
  const v = (key: AddressField): string => clean(values[key])
  const street = clean(values['street-address'], 500) || [v('address-line1'), v('address-line2'), v('address-line3')].filter(Boolean).join('\n')
  return {
    name: v('name') || [v('given-name'), v('additional-name'), v('family-name')].filter(Boolean).join(' '),
    organization: v('organization'),
    street,
    city: v('address-level2'),
    state: v('address-level1'),
    zip: v('postal-code'),
    country: countryCode(v('country')),
    phone: v('tel'),
    email: v('email')
  }
}

function offerAddress(wcId: number, tabId: string, profileId: string, host: string, values: Record<string, string>): void {
  const found = addressFrom(values)
  // Chromium's least an address is: a street, and a postcode or a city.
  if (!found.street || !(found.zip || found.city)) return
  const known = listAddresses(profileId)
  const keys = ['name', 'organization', 'street', 'city', 'state', 'zip', 'phone', 'email'] as const
  // Nothing new in it: every part the form gave is in a saved address already.
  if (known.some((a) => keys.every((key) => !found[key] || same(a[key], found[key])) && (!found.country || a.country === found.country))) return
  // The same person at the same street with something changed or added is that address, updated.
  const older = known.find((a) => found.name && same(a.name, found.name) && same(a.street.split('\n')[0], found.street.split('\n')[0]))
  const merged = older ? { ...older, ...Object.fromEntries(Object.entries(found).filter(([, value]) => value)) } : found
  const lines = [merged.name, merged.organization, ...merged.street.split('\n'), [merged.city, merged.state, merged.zip].filter(Boolean).join(', '), merged.country ? countryName(merged.country) : '', merged.phone, merged.email].filter(Boolean)
  queue({ offer: { requestId: uid(), kind: 'address', update: !!older, host, lines }, tabId, profileId, wcId, apply: () => void saveAddress({ ...merged, id: older?.id, profileId }).catch(() => windows.forTab(tabId)?.toast('Couldn’t save this address')) })
}

async function offerCard(wcId: number, tabId: string, profileId: string, host: string, values: Record<string, string>): Promise<void> {
  const digits = clean(values['cc-number'], 40).replace(/[\s-]/g, '')
  if (!validCardNumber(digits)) return
  let month = Number(values['cc-exp-month'])
  let year = Number(values['cc-exp-year'])
  const both = /^\s*(\d{1,2})\s*[/\-.\s]\s*(\d{2}|\d{4})\s*$/.exec(values['cc-exp'] ?? '') ?? /^(\d{2})(\d{2})$/.exec((values['cc-exp'] ?? '').trim())
  if (both) [month, year] = [Number(both[1]), Number(both[2])]
  if (!Number.isInteger(month) || month < 1 || month > 12) month = MONTHS.findIndex((m) => m.toLowerCase().startsWith(String(values['cc-exp-month'] ?? '').trim().toLowerCase().slice(0, 3)) && String(values['cc-exp-month'] ?? '').trim().length >= 3) + 1
  if (year < 100) year += 2000
  if (!(month >= 1 && month <= 12) || !(year >= 2000 && year <= 2100)) return
  const name = clean(values['cc-name']) || [clean(values['cc-given-name']), clean(values['cc-family-name'])].filter(Boolean).join(' ')
  const last4 = digits.slice(-4)
  let known: StoredCard | undefined
  for (const card of vault().cards.filter((c) => c.profileId === profileId && c.last4 === last4)) if (!known && await unseal(card) === digits) known = card
  // A saved card with a new date is brought up to date without asking, as in Chrome.
  if (known) {
    if (known.expMonth !== month || known.expYear !== year) {
      try {
        await saveCard({ id: known.id, profileId, name: known.name || name, expMonth: month, expYear: year, nickname: known.nickname })
      } catch {
        // An expired date typed by mistake changes nothing.
      }
    }
    return
  }
  const expiry = `${String(month).padStart(2, '0')}/${String(year).slice(-2)}`
  queue({
    offer: { requestId: uid(), kind: 'card', update: false, host, lines: [cardLabel({ network: cardNetwork(digits), last4: digits.slice(-4), nickname: '' }), `Expires ${expiry}`, name].filter(Boolean), network: cardNetwork(digits) },
    tabId,
    profileId,
    wcId,
    apply: async () => {
      try {
        await saveCard({ profileId, name, number: digits, expMonth: month, expYear: year })
      } catch (error) {
        if (!isolatedTestVault) windows.forTab(tabId)?.toast(String(error).endsWith(KEYCHAIN_HELP) ? KEYCHAIN_LOCKED : 'Couldn’t save this card')
      }
    }
  })
}

function queue(save: PendingSave): void {
  const win = windows.forTab(save.tabId)
  if (!win || !currentOffer(save, win)) return
  const list = saves.get(win)
  if (!list) {
    saves.set(win, [save])
    return present(win)
  }
  // Keep the visible offer and at most one form's worth of waiting sections per page view.
  const waiting = list.slice(1).filter(s => s.wcId === save.wcId)
  if (waiting.length >= MAX_SECTIONS) list.splice(list.indexOf(waiting[0]), 1)
  list.push(save)
}

function currentOffer(save: PendingSave, win: BrowserWindowController): boolean {
  const wc = tabs.view(save.tabId)?.webContents
  if (win.win.isDestroyed() || !wc || wc.isDestroyed() || wc.id !== save.wcId) return false
  const page = save.offer.kind === 'password' ? siteOrigin(wc.getURL()) : undefined
  if (save.offer.kind === 'password' && (win.kind !== 'main' || !save.origin || tabs.get(save.tabId)?.certError ||
    !page || wc.mainFrame.origin !== page || (page !== save.origin && !save.redirected) || win.focusedTabId() !== save.tabId)) return false
  return tabs.get(save.tabId)?.profileId === save.profileId && windows.forTab(save.tabId) === win && win.canPromptFor(save.tabId) && enabled(wc, save.offer.kind, true)
}

function present(win: BrowserWindowController): void {
  const list = saves.get(win)
  while (list?.length) {
    const next = list[0]
    if (!currentOffer(next, win)) {
      list.shift()
      continue
    }
    // A queued offer must not replace a new permission prompt or another active dialog.
    const kind = win.overlayKind()
    if (kind && kind !== 'sidebar' && !(kind === 'peek' && win.state.peekTabId === next.tabId)) break
    win.openOverlay({ kind: 'autofillSave', tabId: next.tabId, autofillSave: next.offer })
    return
  }
  saves.delete(win)
}

function takeOffer(win: BrowserWindowController, requestId: string): PendingSave | undefined {
  const list = saves.get(win)
  if (!list || !requestId || list[0]?.offer.requestId !== requestId) return
  const answered = list.shift()
  const next = list[0]
  if (!next) saves.delete(win)
  else setTimeout(() => {
    if (saves.get(win)?.[0] === next) present(win)
  }, 250)
  return answered
}

export function respondToAutofillSave(win: BrowserWindowController, requestId: string, save: boolean): void {
  const answered = takeOffer(win, requestId)
  if (!answered) return
  const apply = save && currentOffer(answered, win)
  if (win.showingRequest('autofillSave', requestId)) win.closeOverlay()
  if (apply) void answered.apply()
}

/** The offer's overlay was closed some other way (Escape, another overlay): that is a no. */
export function autofillSaveDismissed(win: BrowserWindowController, requestId: string): void {
  takeOffer(win, requestId)
}

// ---------------------------------------------------------------------------

const isAddressField = (field: string): field is AddressField => (ADDRESS_FIELDS as readonly string[]).includes(field)

async function offerLogin(wc: WebContents, frame: WebFrameMain | null, draft: { username: string; password: string }): Promise<void> {
  if (!frame || frame !== wc.mainFrame || frame.detached || !enabled(wc, 'password', true)) return
  const origin = frame.origin
  const tab = tabs.tabForWebContents(wc)
  const win = tab && windows.forTab(tab.id)
  if (!origin || !tab || !win || !win.win.isFocused() || saves.has(win)) return
  const profileId = tab.profileId
  const requestId = uid()
  const current = () => currentOffer(save, win) && win.win.isFocused()
  const save: PendingSave = {
    tabId: tab.id, profileId, wcId: wc.id, origin, submittedAt: performance.now(),
    offer: { requestId, kind: 'password', host: origin, update: false, lines: [] },
    apply: () => {
      void confirmLogin(profileId, origin, draft, proposal?.replacing, current).then(saved => {
        if (saved && current()) win.toast(save.offer.update ? 'Password updated' : 'Password saved in OpenArc')
      }).catch(() => {
        if (current()) win.toast('Couldn’t save this login. Reopen saved passwords and try again.')
      })
    }
  }
  let proposal: Awaited<ReturnType<typeof proposedLogin>>
  if (!current()) return
  // Signing in can move on to another host while the saved logins are read.
  const moved = (): void => { save.redirected = performance.now() - save.submittedAt! < LOGIN_REDIRECT_MS }
  wc.on('did-navigate', moved)
  try {
    proposal = await proposedLogin(profileId, origin, draft)
  } catch {
    if (current()) win.toast(KEYCHAIN_LOCKED)
    return
  } finally {
    if (!wc.isDestroyed()) wc.off('did-navigate', moved)
  }
  if (!proposal || !current() || saves.has(win)) return
  save.offer.update = !!proposal.replacing
  save.offer.lines = [origin, draft.username.replace(/[\p{Cc}\p{Cf}]/gu, '') || 'No username']
  queue(save)
  setTimeout(() => {
    if (saves.get(win)?.[0]?.offer.requestId === requestId) respondToAutofillSave(win, requestId, false)
  }, 60000).unref()
}

export function setupAutofill(): void {
  ipcMain.on('openarc-login-submitted', (event, draft) => void offerLogin(event.sender, event.senderFrame, draft))
  overrideListeners.add(() => {
    verifying = null
    hide()
  })
  ipcMain.on('autofill-field', (event, info: FieldInfo) => {
    const frame = event.senderFrame
    if (!frame || !info || typeof info !== 'object' || typeof info.field !== 'string' || !info.rect) return
    asking = null
    if (info.field === 'password' && info.top && typeof info.loginToken === 'string' && /^[a-f0-9-]{36}$/.test(info.loginToken)) {
      return show(event.sender, frame, { kind: 'password', loginToken: info.loginToken, field: 'password', value: '', rect: info.rect, top: true })
    }
    const kind = isAddressField(info.field) ? 'address' : 'card'
    void showCards(event.sender, frame, { kind, field: info.field as AutofillField, value: String(info.value ?? ''), rect: { x: Number(info.rect.x) || 0, y: Number(info.rect.y) || 0, width: Number(info.rect.width) || 0, height: Number(info.rect.height) || 0 }, top: !!info.top })
  })
  ipcMain.on('autofill-hide', (event, now: boolean) => {
    if (asking?.frame === event.senderFrame) asking = null
    if (!open || open.frame !== event.senderFrame) return
    if (now) return hide()
    // Left a moment: a press on the list takes the focus from the field first.
    if (hiding) clearTimeout(hiding)
    hiding = setTimeout(hide, 200)
  })
  ipcMain.on('autofill-key', (event, key: string) => {
    if (!open || open.frame !== event.senderFrame) return
    const count = open.items.length
    if (key === 'ArrowDown') select(open.selected + 1 >= count ? -1 : open.selected + 1)
    else if (key === 'ArrowUp') select(open.selected < 0 ? count - 1 : open.selected - 1)
    else if ((key === 'Enter' || key === 'Tab') && open.selected >= 0) void pick(open.selected)
    else if (key === 'Escape') hide()
  })
  ipcMain.on('autofill-submit', (event, sections: Record<string, string>[]) => {
    const wc = event.sender
    const tab = tabs.tabForWebContents(wc)
    const win = tab && windows.forTab(tab.id)
    // Nothing is kept from a private window.
    if (!tab || !win || win.kind === 'incognito' || !Array.isArray(sections)) return
    let host = ''
    try {
      host = new URL(event.senderFrame?.url || wc.getURL()).hostname
    } catch {
      return
    }
    // The page can move on while a card is compared with the saved ones, so decide what may be kept first.
    const offers: (() => void | Promise<void>)[] = []
    const { id: wcId } = wc
    const { id: tabId, profileId } = tab
    for (const values of sections.slice(0, MAX_SECTIONS)) {
      if (!values || typeof values !== 'object') continue
      if (values['cc-number']) {
        if (enabled(wc, 'card') && securePaymentFrame(wc, event.senderFrame)) offers.push(() => offerCard(wcId, tabId, profileId, host, values))
      } else if (enabled(wc, 'address')) offers.push(() => offerAddress(wcId, tabId, profileId, host, values))
    }
    void (async () => { for (const offer of offers) await offer() })()
  })
  app.on('web-contents-created', (_e, wc) => {
    const wcId = wc.id
    const gone = (): void => {
      if (verifying?.wcId === wcId) verifying = null
      if (asking?.wcId === wcId) asking = null
      if (open?.wcId === wcId) hide()
    }
    wc.on('did-navigate', () => {
      gone()
      for (const [win, list] of saves) {
        const current = list[0]
        if (current?.wcId !== wcId || current.offer.kind !== 'password') continue
        current.redirected = performance.now() - current.submittedAt! < LOGIN_REDIRECT_MS
        if (!currentOffer(current, win)) respondToAutofillSave(win, current.offer.requestId, false)
      }
    })
    wc.on('did-frame-navigate', (_event, _url, _code, _status, main, processId, routingId) => {
      if (main) return
      const field = verifying ?? open
      if (field?.wcId !== wcId) return
      const frame = field.frame
      if (frame.isDestroyed() || frame.detached || (frame.processId === processId && frame.routingId === routingId)) gone()
    })
    // A normal form submission can navigate before the user answers the save offer.
    const discard = (): void => {
      gone()
      for (const [win, list] of saves) {
        for (let i = list.length - 1; i >= 0; i--) {
          if (list[i].wcId !== wcId) continue
          if (i === 0) respondToAutofillSave(win, list[i].offer.requestId, false)
          else list.splice(i, 1)
        }
      }
    }
    wc.on('render-process-gone', discard)
    wc.once('destroyed', discard)
    wc.on('blur', () => {
      // Another tab, another window or another app took over; the list's own view taking the press is not that.
      if (open?.wcId === wcId && !hiding) hiding = setTimeout(hide, 200)
    })
  })
}
