import { useMemo, useRef, useState } from 'react'
import { ArrowDown, ArrowUp, CornerDownRight, Minus, Plane, Plus, Trash2 } from 'lucide-react'
import { changedDestinations, cleanLinkRouting, linkAddress, linkPrefixError, linkSettings, resolveLinkRoute, routingProfiles, validLinkCondition, type LinkCondition, type LinkRule, type LinkSettings, type RouteDestination } from '@shared/linkRouting'
import { spaceLabel } from '@shared/spaceIcons'
import type { Settings } from '@shared/types'
import { useStore } from '../../lib/store'
import { invoke } from '../../lib/api'
import { Button, Sheet } from './ui'

const field = 'min-w-0 rounded-[6px] bg-[var(--set-control)] px-2 py-1.5 text-[12px] shadow-[var(--set-control-shadow)] focus-visible:outline-2 focus-visible:outline-[var(--set-accent)]'
const action = 'rounded-md p-1.5 hover:bg-[var(--oa-hover)] disabled:opacity-25'
const placeholder = { app: 'com.apple.mail', domain: 'example.com', starts: 'https://example.com/team/', contains: '/project/', equals: 'https://example.com/' }
const defaultDestination = ({ linkRouting, openExternalLinksInLittleArc }: LinkSettings): RouteDestination =>
  linkRouting.defaultSpaceId ? `space:${linkRouting.defaultSpaceId}` : openExternalLinksInLittleArc ? 'little' : 'recent'

export function AirTrafficControl({ settings, onClose }: { settings: Settings; onClose: () => void }): React.JSX.Element {
  const allSpaces = useStore(s => s.app?.spaces)
  const spaces = useMemo(() => allSpaces?.filter(s => !s.draft) ?? [], [allSpaces])
  const profiles = useStore(s => s.app?.profiles)
  const current = useMemo(() => linkSettings(settings, spaces), [settings.linkRouting, settings.openExternalLinksInLittleArc, spaces])
  const [initial, setInitial] = useState(current)
  const [owners, setOwners] = useState(() => routingProfiles(spaces))
  const [rules, setRules] = useState(initial.linkRouting.routes)
  const [fallback, setFallback] = useState(() => defaultDestination(initial))
  const stale = useMemo(() => JSON.stringify(current) !== JSON.stringify(initial), [current, initial])
  const [test, setTest] = useState('')
  const [testApp, setTestApp] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const list = useRef<HTMLDivElement>(null)
  const destinations = new Map<RouteDestination, string>([['little', 'Little OpenArc'], ['recent', 'Most Recent Space']])
  for (const space of spaces) {
    const profile = profiles?.find(p => p.id === space.profileId)
    const name = spaceLabel(space) || 'Untitled Space'
    destinations.set(`space:${space.id}`, profile && spaces.some(s => s.profileId !== space.profileId) ? name + ' · ' + profile.name : name)
  }
  const rememberNewSpace = (destination: RouteDestination): void => {
    if (!destination.startsWith('space:')) return
    const space = spaces.find(s => s.id === destination.slice(6))
    if (space && !Object.hasOwn(owners, space.id)) setOwners(prev => ({ ...prev, [space.id]: space.profileId }))
  }
  const select = (label: string, value: RouteDestination, change: (v: RouteDestination) => void) => (
    <select aria-label={label} value={value} className={field + ' max-w-[62%] truncate'} onChange={e => {
      const next = e.target.value as RouteDestination
      rememberNewSpace(next)
      change(next)
    }}>
      {!destinations.has(value) && <option value={value} disabled>Choose a Space</option>}
      {[...destinations].map(([id, name]) => <option value={id} key={id}>{name}</option>)}
    </select>
  )
  const patch = (index: number, values: Partial<LinkRule>): void => setRules(prev => prev.map((rule, i) => i === index ? { ...rule, ...values } : rule))
  const addCondition = (i: number): void => {
    patch(i, { conditions: [...rules[i].conditions, { match: 'contains', value: '' }] })
    requestAnimationFrame(() => list.current?.children[i]?.querySelectorAll('input')[rules[i].conditions.length]?.focus())
  }
  const move = (index: number, by: number): void => {
    const next = [...rules]
    next.splice(index + by, 0, ...next.splice(index, 1))
    setRules(next)
  }
  const add = (): void => {
    const destination: RouteDestination = spaces.length ? `space:${spaces[0].id}` : 'recent'
    rememberNewSpace(destination)
    setRules([...rules, { conditions: [{ match: 'domain', value: '' }], mode: 'all', destination }])
    requestAnimationFrame(() => list.current?.children[rules.length]?.querySelector('input')?.focus())
  }
  const defaultSpaceId = fallback.startsWith('space:') ? fallback.slice(6) : undefined
  const linkRouting = cleanLinkRouting({ defaultSpaceId, routes: rules }, spaces)
  const changed = changedDestinations(linkRouting, owners, spaces)
  const valid = !stale && !changed.length && destinations.has(fallback) && rules.length === linkRouting.routes.length
  const config = { linkRouting, openExternalLinksInLittleArc: fallback === 'little' }
  const sources = new Map<string, string>()
  for (const rule of linkRouting.routes) for (const c of rule.conditions) {
    if (c.match === 'app' && !sources.has(c.value.toLowerCase())) sources.set(c.value.toLowerCase(), c.value)
  }
  const source = sources.get(testApp.toLowerCase()) ?? ''
  const preview = valid && linkAddress(test.trim()) ? resolveLinkRoute(test.trim(), config, spaces, true, source) : undefined
  const winner = preview?.ruleIndex
  const showRule = (index: number): void => {
    const card = list.current?.children[index]
    card?.scrollIntoView({ block: 'nearest' })
    card?.querySelector('input')?.focus({ preventScroll: true })
  }
  const reload = (): void => {
    setInitial(current)
    setOwners(routingProfiles(spaces))
    setFallback(defaultDestination(current))
    setRules(current.linkRouting.routes)
    setTestApp('')
    setError('')
  }
  const chooseApp = async (condition: LinkCondition): Promise<void> => {
    setError('')
    try {
      const value = await invoke('settings.chooseLinkSource')
      if (value) setRules(prev => prev.map(rule => rule.conditions.includes(condition)
        ? { ...rule, conditions: rule.conditions.map(c => c === condition ? { ...c, value } : c) }
        : rule))
    } catch {
      setError('Couldn’t read the selected app. Choose another app or enter its bundle ID.')
    }
  }
  const save = async (): Promise<void> => {
    if (!valid || saving) return
    setSaving(true)
    try {
      const saved = await invoke('settings.saveLinkRouting', { config, expected: initial, profiles: owners })
      if (!saved) {
        setSaving(false)
        setError('Link settings changed. Review the destinations and try again.')
        return
      }
      onClose()
    } catch {
      setSaving(false)
      setError('Couldn’t save routes. Check the destination Spaces and try again.')
    }
  }
  return (
    <Sheet title="Air Traffic Control" wide onClose={onClose}>
      <div className="min-h-0 overflow-y-auto px-1 pb-1">
        <p className="oa-dim text-[12px] leading-[17px]">The first matching rule wins. A link opens with the accounts of its destination Space. Incognito always stays private.</p>
        <div className="mt-4 flex items-center justify-between gap-2">
          <div className="text-[13px] font-semibold">Default<div className="oa-dim text-[11px] font-normal">Links from other apps</div></div>
          {select('Default destination', fallback, setFallback)}
        </div>
        <div ref={list} className="my-3 space-y-2">
          {rules.map((rule, i) => (
            <div key={i} className="rounded-[10px] border border-[var(--oa-divider)] bg-[var(--set-card)] p-2.5" style={i === winner ? { borderColor: 'var(--set-accent)' } : undefined}>
              {rule.conditions.length > 1 && (
                <label className="mb-2 flex items-center gap-2 text-[12px]">Match
                  <select className={field} aria-label={`Condition mode ${i + 1}`} value={rule.mode} onChange={e => patch(i, { mode: e.target.value as LinkRule['mode'] })}>
                    <option value="all">all</option>
                    <option value="any">any</option>
                  </select>
                  of these conditions
                </label>
              )}
              {rule.conditions.map((condition, j) => {
                const label = j ? `${i + 1}.${j + 1}` : String(i + 1)
                const edit = (change: Partial<LinkCondition>): void => patch(i, { conditions: rule.conditions.map((c, n) => n === j ? { ...c, ...change } : c) })
                const app = condition.match === 'app'
                return (
                  <div key={j} className="mb-1.5">
                    <div className="flex items-center gap-2">
                      <select aria-label={`Match ${label}`} className={field} value={condition.match} onChange={e => {
                        const match = e.target.value as LinkCondition['match']
                        edit({ match, value: app || match === 'app' ? '' : condition.value })
                      }}>
                        <option value="domain">Domain is</option>
                        <option value="contains">URL contains</option>
                        <option value="starts">URL starts with</option>
                        <option value="equals">URL is equal to</option>
                        <option value="app">Source app is</option>
                      </select>
                      <input className={field + ' flex-1'} aria-label={`${app ? 'Bundle ID' : 'URL pattern'} ${label}`} spellCheck={false} autoComplete="off" maxLength={app ? 255 : 2048} value={condition.value} placeholder={placeholder[condition.match]} onChange={e => edit({ value: e.target.value })} />
                      {app && <button className="shrink-0 text-[12px] text-[var(--set-accent)]" aria-label={`Choose source app ${label}`} onClick={() => void chooseApp(condition)}>Choose…</button>}
                      {rule.conditions.length > 1 && <button aria-label={`Remove condition ${label}`} className={action} onClick={() => patch(i, { conditions: rule.conditions.filter((_, n) => n !== j) })}><Minus size={14} /></button>}
                    </div>
                    {condition.value && !validLinkCondition(condition) && <div className="mt-1 text-[11.5px]">{
                      app ? 'Enter an app bundle ID like com.apple.mail.' :
                      condition.match === 'domain' ? 'Enter a host without a path or wildcard. Subdomains are included.' :
                      condition.match === 'starts' ? linkPrefixError(condition.value) ?? 'Check the address prefix.' :
                      condition.match === 'contains' ? 'Enter part of a web address.' :
                      'Enter a complete URL beginning with http:// or https://.'
                    }</div>}
                  </div>
                )
              })}
              <button className="inline-flex items-center gap-1 rounded-md py-1 text-[11.5px] text-[var(--set-accent)] disabled:opacity-40" disabled={rule.conditions.length >= 16} onClick={() => addCondition(i)}><Plus size={12} />Add Condition</button>
              <div className="mt-2 flex items-center gap-1">
                <CornerDownRight size={14} className="oa-dim mx-1 shrink-0" />
                {select(`Destination ${i + 1}`, rule.destination, destination => patch(i, { destination }))}
                <div className="flex-1" />
                <button aria-label={`Move rule ${i + 1} up`} disabled={!i} className={action} onClick={() => move(i, -1)}><ArrowUp size={14} /></button>
                <button aria-label={`Move rule ${i + 1} down`} disabled={i === rules.length - 1} className={action} onClick={() => move(i, 1)}><ArrowDown size={14} /></button>
                <button aria-label={`Delete rule ${i + 1}`} className={action + ' hover:text-red-500'} onClick={() => setRules(rules.filter((_, n) => n !== i))}><Trash2 size={14} /></button>
              </div>
            </div>
          ))}
        </div>
        <Button disabled={rules.length >= 256} onClick={add} className="inline-flex items-center gap-1"><Plus size={14} />New Route</Button>
        <div className="mt-4 border-t border-[var(--oa-divider)] pt-3">
          <label className="text-[12px] font-medium">Test an incoming link
            <input className={field + ' mt-1.5 block w-full'} spellCheck={false} autoComplete="off" aria-label="Test an incoming link" placeholder="https://example.com" value={test} onChange={e => setTest(e.target.value)} />
          </label>
          {sources.size > 0 && <>
            <label className="mt-2 flex items-center gap-3 text-[12px]">From
              <select className={field + ' flex-1 truncate'} aria-label="Test source app" value={source} onChange={e => setTestApp(e.target.value)}>
                <option value="">Other or unknown app</option>
                {[...sources.values()].map(id => <option key={id} value={id}>{id}</option>)}
              </select>
            </label>
            <div className="oa-dim mt-1.5 text-[11px]">App conditions only match when macOS identifies the sender.</div>
          </>}
          <div role="status" className="mt-2 flex items-center gap-1.5 text-[12px]">
            <Plane size={14} className="oa-dim shrink-0" />
            <span className="oa-dim min-w-0 break-words">{!test.trim() ? 'The link stays here and won’t open.' : !valid ? 'Complete the routes above.' : preview ? 'Opens in ' + destinations.get(preview.destination) : 'Enter a complete web address.'}</span>
            {preview && (winner === undefined
              ? <span className="oa-dim ml-auto shrink-0">Default</span>
              : <button type="button" aria-label={`Show rule ${winner + 1}`} className="ml-auto shrink-0 rounded text-[var(--set-accent)] hover:underline" onClick={() => showRule(winner)}>Rule {winner + 1}</button>)}
          </div>
        </div>
      </div>
      {stale ? (
        <div role="alert" className="mt-2 flex items-center gap-3 text-[12px]">
          <span className="flex-1">Link settings changed elsewhere. Reloading replaces your unsaved edits.</span>
          <Button onClick={reload}>Reload routes</Button>
        </div>
      ) : changed.length ? (
        <div role="alert" className="mt-2 flex items-center gap-3 text-[12px]">
          <span className="max-h-20 flex-1 overflow-auto">Destination profiles changed. {changed.map(s => (spaceLabel(s) || 'Untitled Space') + ' → ' + (profiles?.find(p => p.id === s.profileId)?.name ?? 'Unknown profile')).join(', ')}</span>
          <Button onClick={() => { setOwners(routingProfiles(spaces)); setError('') }}>Use these profiles</Button>
        </div>
      ) : error && <div role="alert" className="mt-2 text-[12px]">{error}</div>}
      <div className="mt-4 flex shrink-0 justify-end gap-2"><Button onClick={onClose}>Cancel</Button><Button tone="accent" disabled={!valid || saving} onClick={save}>Done</Button></div>
    </Sheet>
  )
}
