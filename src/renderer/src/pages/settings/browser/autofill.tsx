import { useEffect, useMemo, useState } from 'react'
import { CreditCard, MapPin, Pencil } from 'lucide-react'
import { addressSummary, cardLabel, type AutofillAddress, type AutofillCard } from '@shared/autofill'
import { invoke } from '../../../lib/api'
import { Button, Dialog, Empty, IconButton, RemoveItem, Row, Select, SEP, set, Subpage, TextField, ToggleRow, type PageProps } from './kit'

/** Chrome's "Payment methods" and "Addresses and more" pages, for what OpenArc's own autofill has saved. */

const icon = (Icon: typeof MapPin): React.ReactNode => <Icon size={20} strokeWidth={1.75} className="shrink-0" style={{ color: 'var(--cr-text2)' }} />

function Field({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <label className="mb-3 block">
      <span className="mb-1 block text-[12px]" style={{ color: 'var(--cr-text2)' }}>
        {label}
      </span>
      {children}
    </label>
  )
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

function useCountries(): [string, string][] {
  return useMemo(() => {
    const names = new Intl.DisplayNames(['en'], { type: 'region' })
    const out: [string, string][] = []
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b)
        const name = names.of(code)
        if (name && name !== code && !/^(Unknown|Pseudo|world|EZ|UN|ZZ)/i.test(name) && !['EU', 'EZ', 'UN', 'QO', 'XA', 'XB', 'ZZ'].includes(code)) out.push([code, name])
      }
    }
    return out.sort((x, y) => x[1].localeCompare(y[1]))
  }, [])
}

function AddressDialog({ address, profileId, onDone }: { address: AutofillAddress | null; profileId?: string; onDone: () => void }): React.JSX.Element {
  const countries = useCountries()
  const [a, setA] = useState({
    name: address?.name ?? '',
    organization: address?.organization ?? '',
    street: address?.street ?? '',
    city: address?.city ?? '',
    state: address?.state ?? '',
    zip: address?.zip ?? '',
    country: address?.country || new Intl.Locale(navigator.language).region || 'US',
    phone: address?.phone ?? '',
    email: address?.email ?? ''
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const field = (key: keyof typeof a, label: string, autoFocus = false): React.JSX.Element => (
    <Field label={label}>
      <TextField value={a[key]} onChange={(v) => setA((x) => ({ ...x, [key]: v }))} label={label} autoFocus={autoFocus} />
    </Field>
  )
  const filled = [a.name, a.organization, a.street, a.city, a.state, a.zip, a.phone, a.email].some((v) => v.trim())
  const save = async (): Promise<void> => {
    setBusy(true)
    setError(false)
    try {
      await invoke('autofill.saveAddress', { ...a, id: address?.id, profileId })
      onDone()
    } catch {
      setBusy(false)
      setError(true)
    }
  }
  return (
    <Dialog
      title={address ? 'Edit address' : 'Add address'}
      onClose={() => !busy && onDone()}
      buttons={
        <>
          <Button disabled={busy} onClick={onDone}>Cancel</Button>
          <Button primary disabled={busy || !filled} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Country/Region">
        <Select value={a.country} options={countries} onChange={(country) => setA((x) => ({ ...x, country }))} width={300} label="Country/Region" />
      </Field>
      {field('name', 'Name', true)}
      {field('organization', 'Organization')}
      <Field label="Street address">
        <textarea
          value={a.street}
          aria-label="Street address"
          rows={2}
          spellCheck={false}
          onChange={(e) => setA((x) => ({ ...x, street: e.target.value }))}
          className="w-full resize-none rounded-[8px] border px-3 py-2 text-[13px] outline-none focus:border-[var(--cr-accent)]"
          style={{ background: 'var(--cr-field)', borderColor: 'var(--cr-outline)', color: 'var(--cr-text)' }}
        />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        {field('city', 'City')}
        {field('state', 'State')}
        {field('zip', 'ZIP code')}
      </div>
      <div className="grid grid-cols-2 gap-3">
        {field('phone', 'Phone')}
        {field('email', 'Email')}
      </div>
      {error && <p role="alert" style={{ color: 'var(--cr-danger)' }}>Couldn’t save this address. Try again.</p>}
    </Dialog>
  )
}

export function AddressesSubpage({ settings, info, go }: PageProps): React.JSX.Element {
  const profileId = info?.profileId ?? undefined
  const [addresses, setAddresses] = useState<AutofillAddress[]>([])
  const [editing, setEditing] = useState<AutofillAddress | 'new' | null>(null)
  const refresh = (): void => void invoke('autofill.addresses', { profileId }).then(setAddresses).catch(() => undefined)
  useEffect(refresh, [profileId])
  return (
    <Subpage section="Autofill and passwords" title="Addresses and more" onBack={() => go('autofill', true)}>
      <ToggleRow label="Save and fill addresses" sub="Includes information like phone numbers, email, and shipping addresses" keywords="Autofill, Addresses" value={settings.autofillAddresses} onChange={(autofillAddresses) => set({ autofillAddresses })} />
      <Row label="Addresses">
        <Button onClick={() => setEditing('new')}>Add</Button>
      </Row>
      {addresses.length === 0 ? (
        <Empty>Saved addresses will appear here</Empty>
      ) : (
        addresses.map((a) => (
          <div key={a.id} className={`flex min-h-[48px] items-center gap-4 pl-5 pr-3 ${SEP}`}>
            {icon(MapPin)}
            <span className="min-w-0 flex-1 truncate">{addressSummary(a) || a.email || a.phone}</span>
            <IconButton title="Edit" onClick={() => setEditing(a)}>
              <Pencil size={16} />
            </IconButton>
            <RemoveItem title="Remove address" onRemove={() => invoke('autofill.deleteAddress', { id: a.id }).then(refresh)}>
              {addressSummary(a) || a.email || a.phone} will be removed from this profile.
            </RemoveItem>
          </div>
        ))
      )}
      {editing && (
        <AddressDialog
          address={editing === 'new' ? null : editing}
          profileId={profileId}
          onDone={() => {
            setEditing(null)
            refresh()
          }}
        />
      )}
    </Subpage>
  )
}

// ---------------------------------------------------------------------------
// Payment methods
// ---------------------------------------------------------------------------

const MONTHS: [string, string][] = Array.from({ length: 12 }, (_, i) => [String(i + 1), String(i + 1).padStart(2, '0')])

function CardDialog({ card, profileId, onDone }: { card: AutofillCard | null; profileId?: string; onDone: () => void }): React.JSX.Element {
  const thisYear = new Date().getFullYear()
  const years = useMemo((): [string, string][] => Array.from({ length: 20 }, (_, i) => [String(thisYear + i), String(thisYear + i)]), [thisYear])
  const [number, setNumber] = useState('')
  const [name, setName] = useState(card?.name ?? '')
  const [nickname, setNickname] = useState(card?.nickname ?? '')
  const [month, setMonth] = useState(String(card?.expMonth ?? new Date().getMonth() + 1))
  const [year, setYear] = useState(String(card && card.expYear >= thisYear ? card.expYear : thisYear))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async (): Promise<void> => {
    setBusy(true)
    try {
      await invoke('autofill.saveCard', { id: card?.id, profileId, name, nickname, number: number.trim() || undefined, expMonth: Number(month), expYear: Number(year) })
      onDone()
    } catch (err) {
      setBusy(false)
      setError(String((err as Error).message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))
    }
  }
  return (
    <Dialog
      title={card ? 'Edit card' : 'Add card'}
      onClose={() => !busy && onDone()}
      buttons={
        <>
          <Button disabled={busy} onClick={onDone}>Cancel</Button>
          <Button primary disabled={busy || (!card && !number.trim())} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <Field label="Card number">
        <TextField value={number} onChange={(v) => (setNumber(v), setError(''))} placeholder={card ? `••••  ••••  ••••  ${card.last4}` : undefined} invalid={/number/i.test(error)} autoFocus label="Card number" />
      </Field>
      <Field label="Expiration date">
        <span className="flex gap-3">
          <Select value={month} options={MONTHS} onChange={(v) => (setMonth(v), setError(''))} width={90} label="Expiration month" />
          <Select value={year} options={years} onChange={(v) => (setYear(v), setError(''))} width={110} label="Expiration year" />
        </span>
      </Field>
      <Field label="Name on card">
        <TextField value={name} onChange={setName} label="Name on card" />
      </Field>
      <Field label="Card nickname">
        <TextField value={nickname} onChange={setNickname} label="Card nickname" />
      </Field>
      {error && (
        <div role="alert" className="pb-1 text-[12px]" style={{ color: 'var(--cr-danger)' }}>
          {error}
        </div>
      )}
      <div className="text-[12px]" style={{ color: 'var(--cr-text2)' }}>
        The card number is kept on this Mac only, encrypted with your keychain. OpenArc does not save security codes.
      </div>
    </Dialog>
  )
}

export function PaymentsSubpage({ settings, info, go }: PageProps): React.JSX.Element {
  const profileId = info?.profileId ?? undefined
  const [cards, setCards] = useState<AutofillCard[]>([])
  const [editing, setEditing] = useState<AutofillCard | 'new' | null>(null)
  const refresh = (): void => void invoke('autofill.cards', { profileId }).then(setCards).catch(() => undefined)
  useEffect(refresh, [profileId])
  return (
    <Subpage section="Autofill and passwords" title="Payment methods" onBack={() => go('autofill', true)}>
      <ToggleRow label="Save and fill payment methods" sub="Fills in payment forms with your saved payment methods" keywords="Autofill, Credit cards" value={settings.autofillCards} onChange={(autofillCards) => set({ autofillCards })} />
      <ToggleRow
        label="Always verify when using autofill"
        sub="Use Touch ID or your Mac’s password before a saved card is filled in"
        keywords="Touch ID, Verify"
        value={settings.autofillCardAuth}
        disabled={!settings.autofillCards}
        onChange={(autofillCardAuth) => set({ autofillCardAuth })}
      />
      <Row label="Payment methods">
        <Button onClick={() => setEditing('new')}>Add</Button>
      </Row>
      {cards.length === 0 ? (
        <Empty>Saved payment methods will appear here</Empty>
      ) : (
        cards.map((c) => (
          <div key={c.id} className={`flex min-h-[48px] items-center gap-4 pl-5 pr-3 ${SEP}`}>
            {icon(CreditCard)}
            <span className="min-w-0 flex-1 truncate">
              {cardLabel(c)}
              <span style={{ color: 'var(--cr-text2)' }}>{`  ·  ${String(c.expMonth).padStart(2, '0')}/${String(c.expYear).slice(-2)}${c.name ? `  ·  ${c.name}` : ''}`}</span>
            </span>
            <IconButton title="Edit" onClick={() => setEditing(c)}>
              <Pencil size={16} />
            </IconButton>
            <RemoveItem title="Remove payment method" onRemove={() => invoke('autofill.deleteCard', { id: c.id }).then(refresh)}>
              {cardLabel(c)} will be removed from this profile.
            </RemoveItem>
          </div>
        ))
      )}
      {editing && (
        <CardDialog
          card={editing === 'new' ? null : editing}
          profileId={profileId}
          onDone={() => {
            setEditing(null)
            refresh()
          }}
        />
      )}
    </Subpage>
  )
}
