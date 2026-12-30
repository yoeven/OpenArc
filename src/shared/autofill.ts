/**
 * Autofill of addresses and payment cards: what is saved, and the kinds of form field it goes into.
 * The field kinds are the HTML `autocomplete` tokens, which is also how the page half names what it found.
 */

export interface AutofillAddress {
  id: string
  profileId: string
  /** Full name. */
  name: string
  organization: string
  /** Street address, one line per line of the address. */
  street: string
  city: string
  /** As it is written on a letter: "CA", "Bayern". */
  state: string
  zip: string
  /** ISO 3166-1 alpha-2, upper case. */
  country: string
  phone: string
  email: string
  createdAt: number
  lastUsedAt: number | null
  useCount: number
}

/** A saved card as everything but the main process sees it: never the number. */
export interface AutofillCard {
  id: string
  profileId: string
  /** Name on the card. */
  name: string
  last4: string
  network: CardNetwork
  expMonth: number
  /** Four digits. */
  expYear: number
  nickname: string
  createdAt: number
  lastUsedAt: number | null
  useCount: number
}

type CardNetwork = 'visa' | 'mastercard' | 'amex' | 'discover' | 'diners' | 'jcb' | 'unionpay' | 'card'

export const ADDRESS_FIELDS = ['name', 'given-name', 'additional-name', 'family-name', 'organization', 'street-address', 'address-line1', 'address-line2', 'address-line3', 'address-level2', 'address-level1', 'postal-code', 'country', 'tel', 'email'] as const
const CARD_FIELDS = ['cc-name', 'cc-given-name', 'cc-family-name', 'cc-number', 'cc-exp', 'cc-exp-month', 'cc-exp-year', 'cc-csc'] as const
export type AddressField = (typeof ADDRESS_FIELDS)[number]
type CardField = (typeof CARD_FIELDS)[number]
export type AutofillField = AddressField | CardField | 'password'

/** A line of the suggestion list under a field. */
export interface AutofillSuggestion {
  id: string
  kind: 'address' | 'card' | 'password'
  /** What goes into the field the list hangs from. */
  label: string
  /** What tells this entry from the others. */
  sublabel: string
  network?: CardNetwork
}

/** What the suggestion list shows. */
export interface AutofillPopup {
  kind: 'address' | 'card' | 'password'
  items: AutofillSuggestion[]
  /** The line the arrow keys are on; -1 for none. */
  selected: number
}

/** What a form held when it was sent, for the offer to save it. */
export interface AutofillSaveOffer {
  requestId: string
  kind: 'address' | 'card' | 'password'
  /** Updating a saved entry rather than adding one. */
  update: boolean
  host: string
  /** The lines the prompt shows: the address as on an envelope, or the card and its expiry. */
  lines: string[]
  network?: CardNetwork
}

/** The network a card number belongs to, by its first digits (Chromium's ranges). */
export function cardNetwork(number: string): CardNetwork {
  const n = number.replace(/\D/g, '')
  if (/^4/.test(n)) return 'visa'
  if (/^(5[1-5]|2(2[2-9]|[3-6]|7[01]|720))/.test(n)) return 'mastercard'
  if (/^3[47]/.test(n)) return 'amex'
  if (/^(6011|64[4-9]|65)/.test(n)) return 'discover'
  if (/^(30[0-5]|3095|36|3[89])/.test(n)) return 'diners'
  if (/^35(2[89]|[3-8])/.test(n)) return 'jcb'
  if (/^62/.test(n)) return 'unionpay'
  return 'card'
}

const CARD_NETWORK_NAMES: Record<CardNetwork, string> = { visa: 'Visa', mastercard: 'Mastercard', amex: 'Amex', discover: 'Discover', diners: 'Diners Club', jcb: 'JCB', unionpay: 'UnionPay', card: 'Card' }

/** The Luhn check every card number passes. */
export function validCardNumber(number: string): boolean {
  const n = number.replace(/[\s-]/g, '')
  if (!/^\d{12,19}$/.test(n)) return false
  let sum = 0
  for (let i = 0; i < n.length; i++) {
    let d = Number(n[n.length - 1 - i])
    if (i % 2 === 1) {
      d *= 2
      if (d > 9) d -= 9
    }
    sum += d
  }
  return sum % 10 === 0
}

/** "Visa ••••1234", as Chrome names a card. */
export function cardLabel(card: Pick<AutofillCard, 'network' | 'last4' | 'nickname'>): string {
  return `${card.nickname || CARD_NETWORK_NAMES[card.network]}  ••••${card.last4}`
}

/** An address on one line, for lists: its street, then the rest. */
export function addressSummary(a: Pick<AutofillAddress, 'name' | 'street' | 'city' | 'state' | 'zip'>): string {
  return [a.name, a.street.split('\n')[0], a.city, [a.state, a.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ')
}
