import { ipcRenderer, webFrame } from 'electron'
import { AUTOFILL_PATTERNS } from './autofillPatterns'

/**
 * Autofill of addresses and payment cards, the page half (src/main/autofill.ts has the rest). Runs in every frame:
 * payment forms are often a frame of another site.
 *
 * Works out what each field of a form is for, as Chromium does: by its `autocomplete` attribute, then by what its
 * label and its name say, against Chromium's own table of words (autofillPatterns.ts). Tells the browser when such a
 * field is focused, typed in or its form sent, and puts in what the user picks from the list the browser shows.
 */

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement
type Values = Record<string, string[]>

const ADDRESS = new Set(['name', 'given-name', 'additional-name', 'family-name', 'organization', 'street-address', 'address-line1', 'address-line2', 'address-line3', 'address-level2', 'address-level1', 'postal-code', 'country', 'tel', 'email'])
const CARD = new Set(['cc-name', 'cc-given-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc'])
/** `autocomplete` tokens to the kinds above; the rest of the standard's tokens are not autofill's to fill. */
const TOKENS: Record<string, string> = { 'country-name': 'country', 'tel-national': 'tel', 'address-level3': 'address-line3', 'cc-additional-name': 'ignore' }
const INPUT_BITS: Record<string, number> = { text: 1, search: 1, '': 1, tel: 2, number: 4, email: 16, password: 32 }
const YEAR_WORD = /year|yyyy|\byy\b|jahr|año|\bano\b|année|anno|год|年/i
const MONTH_WORD = /month|\bmm\b|monat|\bmes\b|mois|mese|месяц|月/i

let compiled: { kind: string; positive: RegExp; negative: RegExp | null; where: number; controls: number }[] | null = null
const patterns = (): NonNullable<typeof compiled> =>
  (compiled ??= AUTOFILL_PATTERNS.map(([kind, positive, negative, where, controls]) => ({ kind, positive: new RegExp(positive, 'iu'), negative: negative ? new RegExp(negative, 'iu') : null, where, controls })))

function controlBit(el: Control): number {
  if (el instanceof HTMLSelectElement) return el.multiple ? 0 : 8
  if (el instanceof HTMLTextAreaElement) return 64
  return INPUT_BITS[el.type] ?? 0
}

/** What a reader would take the field to be called: its labels, then what it says of itself, then the text just before it. */
function labelOf(el: Control): string {
  const parts: string[] = []
  for (const label of Array.from(el.labels ?? [])) parts.push(label.textContent ?? '')
  const by = el.getAttribute('aria-labelledby')
  if (by) for (const id of by.split(/\s+/)) parts.push(document.getElementById(id)?.textContent ?? '')
  parts.push(el.getAttribute('aria-label') ?? '', el.getAttribute('placeholder') ?? '', el.getAttribute('title') ?? '')
  let text = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (!text) {
    // A bare field: the nearest text before it in its row.
    for (let node: Node | null = el, hops = 0; node && hops < 3 && !text; node = node.parentNode, hops++) {
      for (let before = node.previousSibling; before && !text; before = before.previousSibling) text = (before.textContent ?? '').replace(/\s+/g, ' ').trim()
    }
  }
  return text.slice(0, 120)
}

function usable(el: Control): boolean {
  return controlBit(el) > 0 && !el.disabled && !(el as HTMLInputElement).readOnly && el.getClientRects().length > 0
}

/** What each field was found to be: reading labels and matching words is done once, not at every keystroke. */
const kinds = new WeakMap<Control, { kind: string; key: string }>()

/** The kind of one field on its own; '' when it has none, 'ignore' when it says it is something else. */
function kindOf(el: Control): string {
  // A page may rename or relabel a field it reuses; what it is called now is part of the key.
  const key = `${el.getAttribute('autocomplete') ?? ''}|${el.getAttribute('name') ?? ''}|${el.id}|${(el as HTMLInputElement).type}|${el.getAttribute('placeholder') ?? ''}`
  const known = kinds.get(el)
  if (known?.key === key) return known.kind
  const kind = readKind(el)
  kinds.set(el, { kind, key })
  return kind
}

function readKind(el: Control): string {
  const bit = controlBit(el)
  const tokens = (el.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/).filter(Boolean)
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = TOKENS[tokens[i]] ?? tokens[i]
    if (ADDRESS.has(token) || CARD.has(token)) return token
    if (/^(username|current-password|new-password|one-time-code|bday|sex|url|photo|impp|language|transaction)/.test(token) || token === 'ignore') return 'ignore'
  }
  const label = labelOf(el)
  const name = `${el.getAttribute('name') ?? ''} ${el.id}`.trim()
  for (const rule of patterns()) {
    if (!(rule.controls & bit)) continue
    // A password box is only ever a card number or its code.
    if (bit === 32 && rule.kind !== 'cc-number' && rule.kind !== 'cc-csc') continue
    for (const [where, text] of [[1, label], [2, name]] as const) {
      if (!(rule.where & where) || !text || !rule.positive.test(text) || rule.negative?.test(text)) continue
      // "Expiration year" reads as a month to Chromium's words for one ("expir…"), which it settles by the order of the fields; the field's own word settles it here.
      if (rule.kind === 'cc-exp-month' && YEAR_WORD.test(text) && !MONTH_WORD.test(text)) return 'cc-exp-year'
      return rule.kind
    }
  }
  if (bit === 16) return 'email'
  if (bit === 2) return 'tel'
  return ''
}

interface Typed {
  el: Control
  kind: string
  /** Fields with the same number are one address or one card. */
  section: number
  declared: boolean
}

/** Every field the form (or, without one, the page) has, with its kind, cut into sections where a kind comes round again. */
function scan(el: Control): Typed[] {
  const owner = el.form
  const controls = (owner ? Array.from(owner.elements) : Array.from(document.querySelectorAll('input, select, textarea')).filter((c) => !(c as Control).form)).slice(0, 300) as Control[]
  const out: Typed[] = []
  let section = 0
  let seen = new Set<string>()
  for (const control of controls) {
    if (!(control instanceof HTMLInputElement || control instanceof HTMLSelectElement || control instanceof HTMLTextAreaElement) || !usable(control)) continue
    const kind = kindOf(control)
    if (!kind || kind === 'ignore') continue
    // A second street or a second card number is the next address or card (shipping, then billing).
    if (seen.has(kind) && kind !== 'tel' && kind !== 'email') {
      section++
      seen = new Set()
    }
    seen.add(kind)
    out.push({ el: control, kind, section, declared: /\b(cc-|address-|postal|given-name|family-name|street|tel|email|name|organization|country)/.test((control.getAttribute('autocomplete') ?? '').toLowerCase()) })
  }
  // "Expiration" in one text box is the whole date unless a year box follows it.
  out.forEach((field, i) => {
    if (field.kind === 'cc-exp-month' && !(field.el instanceof HTMLSelectElement) && !out.slice(i + 1, i + 3).some((next) => next.kind === 'cc-exp-year' && next.section === field.section)) field.kind = 'cc-exp'
  })
  return out
}

/** The fields that would be filled together with `el`, when its form is one autofill acts on. */
function groupOf(el: Control): { field: Typed; fields: Typed[] } | null {
  const all = scan(el)
  const field = all.find((f) => f.el === el)
  if (!field || field.kind === 'cc-csc') return null
  const card = CARD.has(field.kind)
  const fields = all.filter((f) => f.section === field.section && CARD.has(f.kind) === card)
  if (card) return fields.some((f) => f.kind === 'cc-number') || field.declared ? { field, fields } : null
  // Chromium wants three fields of an address before it calls a form one; a field that says what it is needs no company.
  return new Set(fields.map((f) => f.kind)).size >= 3 || field.declared ? { field, fields } : null
}

// ---------------------------------------------------------------------------
// Putting values in
// ---------------------------------------------------------------------------

const normal = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')

function expiryFor(el: HTMLInputElement, values: Values): string {
  const month = values['cc-exp-month']?.[0] ?? ''
  const year = values['cc-exp-year']?.[0] ?? ''
  if (!month || !year) return ''
  const hint = `${el.placeholder} ${labelOf(el)}`.toLowerCase()
  const long = /y{4}|a{4}|j{4}|\b\d{2}\s*\/\s*\d{4}\b/.test(hint) || (el.maxLength >= 7 && !/\byy\b/.test(hint))
  const separator = /mm\s*-\s*yy/.test(hint) ? '-' : /mm\s+\/\s+yy/.test(hint) ? ' / ' : el.maxLength === 4 ? '' : '/'
  return `${month}${separator}${long ? year : year.slice(-2)}`
}

/** What a field of this kind gets: null when there is nothing for it. */
function valueFor(field: Pick<Typed, 'el' | 'kind'>, values: Values): string | null {
  const el = field.el
  const candidates = (field.kind === 'cc-exp' ? [expiryFor(el as HTMLInputElement, values)] : values[field.kind] ?? []).filter(Boolean)
  if (!candidates.length) return null
  if (el instanceof HTMLSelectElement) {
    for (const candidate of candidates) {
      const wanted = normal(candidate)
      const option = Array.from(el.options).find((o) => normal(o.value) === wanted || normal(o.text) === wanted)
      if (option) return option.value
    }
    // A year list may be two digits or four, a month list a number with its name after it.
    const loose = Array.from(el.options).find((o) => candidates.some((c) => normal(o.text).startsWith(normal(c)) && normal(c).length >= 3))
    return loose ? loose.value : null
  }
  if (field.kind === 'cc-exp-year') return el.maxLength === 2 || /\byy\b/i.test((el as HTMLInputElement).placeholder) ? candidates[candidates.length - 1] : candidates[0]
  if (field.kind === 'street-address') return el instanceof HTMLTextAreaElement ? candidates[candidates.length - 1] : candidates[0]
  if (field.kind === 'tel' && ((el as HTMLInputElement).type === 'number' || (el.maxLength > 0 && el.maxLength < candidates[0].length))) return candidates.find((c) => /^\d+$/.test(c) && (el.maxLength <= 0 || c.length <= el.maxLength)) ?? candidates[0]
  return candidates[0]
}

const FILLED = 'data-oa-autofilled'
let styled = false
/** Chrome's tint for a field autofill filled. */
function style(): void {
  if (styled) return
  styled = true
  webFrame.insertCSS(
    `[${FILLED}] { background-color: light-dark(rgb(232, 240, 254), rgba(70, 90, 126, 0.4)) !important; background-image: none !important; color: fieldtext !important; }`,
    { cssOrigin: 'user' }
  )
}

function setValue(el: Control, value: string): void {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const focused = document.activeElement === el
  if (!focused) el.dispatchEvent(new FocusEvent('focus'))
  el.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Unidentified' }))
  // The element's own setter: a page that wraps `value` (React) still hears the change.
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
  if (!focused) el.dispatchEvent(new FocusEvent('blur'))
}

// ---------------------------------------------------------------------------

// Keep the user's exact field across the native account menu. Never submit a form.
type LoginPreferences = { passwordOffers: boolean; passwordSuggestions: boolean }

function passwordMenu(settings?: LoginPreferences): ((el: Control) => string | undefined) | undefined {
  if (window.top !== window || location.protocol !== 'https:' || !window.isSecureContext) return
  let pending: { field: WeakRef<HTMLInputElement>; until: number; token?: string; account?: WeakRef<HTMLInputElement> } | undefined
  window.addEventListener('contextmenu', event => {
    if (!event.isTrusted) return
    const field = event.composedPath()[0]
    pending = field instanceof HTMLInputElement && field.type === 'password'
      ? { field: new WeakRef(field), until: performance.now() + 90000 } : undefined
  }, true)
  window.addEventListener('pagehide', () => { pending = undefined })
  const eligible = (field: HTMLInputElement, origin: string): boolean =>
    origin === location.origin && document.visibilityState === 'visible' && field.isConnected && field.ownerDocument === document &&
    field.type === 'password' && !field.disabled && !field.readOnly && field.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
    !/\b(one-time-code|cc-\w+)\b/i.test(field.autocomplete) && (!field.form || URL.parse(field.form.action || location.href, document.baseURI)?.origin === origin)
  const accountFor = (field: HTMLInputElement) => {
    const candidates = Array.from(field.form?.elements ?? []).filter((el): el is HTMLInputElement =>
      el instanceof HTMLInputElement && el.form === field.form && /^(text|email)$/.test(el.type) && !el.disabled &&
      /^(?:username|email|)$/.test(el.autocomplete) && (el.type === 'email' || !!el.autocomplete || /^(user(name)?|login|email)$/i.test(el.name)) &&
      el.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    // Password-only forms are valid. Multiple visible accounts or an empty locked field are ambiguous.
    if (candidates.length > 1 || (candidates[0]?.readOnly && !candidates[0].value)) return null
    return candidates.length ? candidates[0] : undefined
  }
  const take = (origin: string, token?: string) => {
    const target = pending
    pending = undefined
    const field = target?.field.deref()
    if (!target || target.token !== token || performance.now() >= target.until || !field || !eligible(field, origin)) return
    const account = accountFor(field)
    if (account === null) return
    if (token && (!settings?.passwordSuggestions || account !== target.account?.deref() || (document.activeElement !== field && (!account || document.activeElement !== account)))) return
    return { field, account }
  }
  ipcRenderer.on('openarc-request-password-draft', (_event, origin: string) => {
    const target = take(origin)
    if (!target) return ipcRenderer.send('openarc-password-draft')
    ipcRenderer.send('openarc-password-draft', target.account?.value ?? '', target.field.value)
  })
  const fill = (field: HTMLInputElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }
  ipcRenderer.on('openarc-fill-password', (_event, origin: string, value: string, username: string, token?: string) => {
    const target = take(origin, token)
    if (!target) return
    const { field, account } = target
    const ready = () => !field.value && !/\bnew-password\b/i.test(field.autocomplete)
    if (!ready() || (account?.value && account.value !== username)) return
    if (account && username && !account.value) {
      fill(account, username)
      if (!eligible(field, origin) || !ready() || account.value !== username || accountFor(field) !== account) return
    }
    fill(field, value)
  })

  if (!settings) return
  const edited = new WeakSet<HTMLInputElement>()
  // requestSubmit() also creates a trusted submit event. Tie it to this form's actual user gesture.
  let submitting: HTMLFormElement | null = null
  const arm = (form: HTMLFormElement | null) => {
    submitting = form
    setTimeout(() => { if (submitting === form) submitting = null }, 0)
  }
  window.addEventListener('keydown', e => {
    if (e.isTrusted && e.key === 'Enter' && e.target instanceof HTMLInputElement) arm(e.target.form)
  }, true)
  window.addEventListener('click', event => {
    if (!event.isTrusted) return
    for (const target of event.composedPath()) {
      if (target instanceof HTMLInputElement || target instanceof HTMLButtonElement) {
        if (target.type === 'submit' || target.type === 'image') arm(target.form)
        break
      }
    }
  }, true)
  const isNew = (field: HTMLInputElement) => /\bnew-password\b/i.test(field.autocomplete)
  const passwords = (form: HTMLFormElement) => Array.from(form.elements).filter((el): el is HTMLInputElement =>
    el instanceof HTMLInputElement && el.form === form && eligible(el, location.origin) &&
    !/\b(?:pin|otp|cvc|cvv|passcode|verification.?code)\b/i.test(el.name + ' ' + el.id))
  window.addEventListener('input', event => {
    const field = event.target
    if (!(field instanceof HTMLInputElement)) return
    if (pending?.token) pending = undefined
    if (event.isTrusted && settings.passwordOffers && field.type === 'password' && field.value) edited.add(field)
    else edited.delete(field)
  }, true)
  window.addEventListener('submit', event => {
    if (!event.isTrusted || !settings.passwordOffers || !window.navigator.userActivation.isActive || !(event.target instanceof HTMLFormElement)) return
    if (submitting !== event.target) return
    submitting = null
    const fields = passwords(event.target)
    const fresh = fields.filter(isNew)
    const candidates = fresh.length ? fresh : fields
    const field = candidates[0]
    if (!field || !edited.has(field) || !field.value || candidates.some(el => el.value !== field.value)) return
    if (event.submitter?.hasAttribute('formaction') && URL.parse(event.submitter.getAttribute('formaction') || location.href, document.baseURI)?.origin !== location.origin) return
    const account = accountFor(field)
    if (account === null) return
    const username = account?.value ?? ''
    if (username.length > 2048 || field.value.length > 16384) return
    edited.delete(field)
    ipcRenderer.send('openarc-login-submitted', { username, password: field.value })
  }, true)
  return el => {
    if (pending?.token) pending = undefined
    if (!settings.passwordSuggestions || !(el instanceof HTMLInputElement) || !el.form || !/^(email|text|password)$/.test(el.type)) return
    const targets = passwords(el.form).filter(field => !isNew(field))
    if (targets.length !== 1 || targets[0].value) return
    const field = targets[0]
    const account = accountFor(field)
    if (account === null || (el !== field && el !== account)) return
    const token = window.crypto.randomUUID()
    pending = { field: new WeakRef(field), account: account && new WeakRef(account), until: performance.now() + 90000, token }
    return token
  }
}

export function provideAutofill(settings?: LoginPreferences): void {
  if (!/^https?:$/.test(location.protocol)) return
  const login = passwordMenu(settings)

  // The fill can arrive after the popup closes (Touch ID). Keep the original
  // targets without retaining a form the page has since replaced.
  let current: { field: WeakRef<Control>; fields: { el: WeakRef<Control>; kind: string }[] } | null = null
  let popup = { open: false, selected: -1 }
  /** The field last pressed or typed in. A page can click and edit its fields itself, and document.execCommand even sends trusted input events. */
  let used: WeakRef<Control> | null = null
  /** Where this frame's corner is on the screen, learnt from the last press in it (a frame of another site has no other way to know). */
  let corner: { x: number; y: number } | null = null
  /** Forms the user typed into: what they hold is offered for saving when they are sent or the page is left. */
  let touched = new WeakSet<HTMLFormElement | Document>()

  const place = (el: Control): { rect: { x: number; y: number; width: number; height: number }; top: boolean } | null => {
    const zoom = webFrame.getZoomFactor()
    const r = el.getBoundingClientRect()
    const rect = { x: r.x * zoom, y: r.y * zoom, width: r.width * zoom, height: r.height * zoom }
    if (process.isMainFrame) return { rect, top: true }
    // Frames of the page's own site can be walked up to the page.
    try {
      let x = 0
      let y = 0
      for (let w: Window = window; w !== w.top; w = w.parent) {
        const frame = w.frameElement
        if (!frame) throw new Error('cross-site')
        const box = frame.getBoundingClientRect()
        x += box.x + frame.clientLeft
        y += box.y + frame.clientTop
      }
      return { rect: { ...rect, x: rect.x + x * zoom, y: rect.y + y * zoom }, top: true }
    } catch {
      return corner ? { rect: { ...rect, x: corner.x + rect.x, y: corner.y + rect.y }, top: false } : null
    }
  }

  const ask = (el: Control, trusted = false): void => {
    const loginToken = trusted && login?.(el)
    if (loginToken) {
      const where = place(el)
      current = null
      if (where) ipcRenderer.send('autofill-field', { field: 'password', loginToken, rect: where.rect, top: where.top })
      return
    }
    const group = groupOf(el)
    const where = group && place(el)
    if (!group || !where) {
      if (popup.open) ipcRenderer.send('autofill-hide', true)
      current = null
      return
    }
    current = { field: new WeakRef(el), fields: group.fields.map(({ el, kind }) => ({ el: new WeakRef(el), kind })) }
    ipcRenderer.send('autofill-field', { field: group.field.kind, value: el instanceof HTMLSelectElement ? '' : el.value, rect: where.rect, top: where.top })
  }
  const control = (target: EventTarget | null): Control | null =>
    target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLTextAreaElement ? (usable(target) ? target : null) : null

  window.addEventListener(
    'mousedown',
    (e) => {
      const zoom = webFrame.getZoomFactor()
      corner = { x: e.screenX - e.clientX * zoom, y: e.screenY - e.clientY * zoom }
    },
    { capture: true, passive: true }
  )
  // A press in a text field shows the list, as in Chrome; tabbing into one does not until something is typed or Down is pressed.
  window.addEventListener(
    'click',
    (e) => {
      const el = control(e.target)
      if (!e.isTrusted || !el || el instanceof HTMLSelectElement || document.activeElement !== el) return
      used = new WeakRef(el)
      ask(el, true)
    },
    true
  )
  window.addEventListener(
    'input',
    (e) => {
      const el = control(e.target)
      if (!el || !e.isTrusted) return
      el.removeAttribute(FILLED)
      touched.add(el.form ?? document)
      if (!(el instanceof HTMLSelectElement) && used?.deref() === el) ask(el)
    },
    true
  )
  window.addEventListener(
    'keydown',
    (e) => {
      const el = control(e.target)
      if (!el || !e.isTrusted || el instanceof HTMLSelectElement) return
      used = new WeakRef(el)
      if (!popup.open) {
        if (e.key === 'ArrowDown' && !el.value && !(el instanceof HTMLTextAreaElement)) ask(el, true)
        return
      }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Escape' || (e.key === 'Enter' && popup.selected >= 0)) {
        e.preventDefault()
        e.stopPropagation()
        ipcRenderer.send('autofill-key', e.key)
      } else if (e.key === 'Tab' && popup.selected >= 0) ipcRenderer.send('autofill-key', 'Tab')
      else if (e.key === 'Tab') ipcRenderer.send('autofill-hide', true)
    },
    true
  )
  window.addEventListener('focusout', () => popup.open && ipcRenderer.send('autofill-hide', false), true)
  for (const moved of ['scroll', 'resize']) window.addEventListener(moved, () => popup.open && ipcRenderer.send('autofill-hide', true), { capture: true, passive: true })

  ipcRenderer.on('autofill-popup', (_event, state: { open: boolean; selected: number }) => {
    popup = state
  })
  ipcRenderer.on('autofill-fill', (_event, values: Values) => {
    const group = current
    const target = group?.field.deref()
    if (!group || !target?.isConnected) return
    style()
    for (const field of group.fields) {
      const el = field.el.deref()
      if (!el?.isConnected) continue
      const value = valueFor({ el, kind: field.kind }, values)
      // What the user typed stays, except in the field they picked the suggestion from.
      if (value === null || (el !== target && !(el instanceof HTMLSelectElement) && el.value && !el.hasAttribute(FILLED))) continue
      setValue(el, value)
      el.setAttribute(FILLED, '')
    }
    touched.add(target.form ?? document)
  })

  // What a form held when it was sent: one set of values for each address or card in it.
  const report = (root: HTMLFormElement | Document): void => {
    const first = (root instanceof HTMLFormElement ? Array.from(root.elements) : Array.from(document.querySelectorAll('input, select, textarea')).filter((c) => !(c as Control).form)).find((c) => control(c)) as Control | undefined
    if (!first) return
    const sections = new Map<string, Record<string, string>>()
    for (const field of scan(first)) {
      const el = field.el
      // A list's value when it is a code or a number ("TX", "11"), else the words the reader saw.
      const value = el instanceof HTMLSelectElement ? (/^[\dA-Za-z]{1,4}$/.test(el.value) ? el.value : (el.selectedOptions[0]?.text ?? '').trim()) : el.value.trim()
      // A country or state list's first line is "Select…": nothing was chosen.
      if (!value || field.kind === 'cc-csc' || (el instanceof HTMLSelectElement && el.selectedIndex === 0 && !el.options[0]?.value)) continue
      const key = `${CARD.has(field.kind) ? 'card' : 'address'}${field.section}`
      const values = sections.get(key) ?? {}
      values[field.kind] ??= value
      sections.set(key, values)
    }
    if (sections.size) ipcRenderer.send('autofill-submit', [...sections.values()])
  }
  window.addEventListener(
    'submit',
    (e) => {
      if (!(e.target instanceof HTMLFormElement)) return
      touched.delete(e.target)
      report(e.target)
    },
    true
  )
  // A form sent by script fires no submit: what the user filled in is read as the page goes.
  window.addEventListener('pagehide', () => {
    for (const form of Array.from(document.forms)) if (touched.has(form)) report(form)
    if (touched.has(document)) report(document)
    touched = new WeakSet()
  })
}
