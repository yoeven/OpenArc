import { useEffect, useRef, useState } from 'react'
import { Bell, Download, KeyRound, Lock, Minus, Pencil, Plus, Trash } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import type { ActionResult } from '@shared/actions'
import type { Settings } from '@shared/types'
import { SEARCH_ENGINES } from '@shared/urls'
import { invoke } from '../../lib/api'
import { ARCHIVE_TIMES } from '../../lib/archive'
import { useStore } from '../../lib/store'
import { Button, Caption, Card, Checkbox, IconSquare, LinkRow, Pane, Row, Select, Sheet, Toggle } from './ui'

const set = (patch: Partial<Settings>): void => {
  invoke('settings.update', patch)
}

const folderName = (p: string | null): string => (p ? p.split(/[\\/]/).filter(Boolean).pop() || p : 'Downloads')

export function ProfilesPane({ settings, profileId }: { settings: Settings; profileId: string | null | undefined }): React.JSX.Element {
  const profiles = useStore(useShallow((s) => s.app?.profiles ?? []))
  const spaceCounts = useStore(
    useShallow((s) => {
      const counts: Record<string, number> = {}
      for (const sp of s.app?.spaces ?? []) if (!sp.draft) counts[sp.profileId] = (counts[sp.profileId] ?? 0) + 1
      return counts
    })
  )
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [mode, setMode] = useState<'new' | 'rename' | null>(null)
  const creation = useRef(0)
  const [deleteId, setDeleteId] = useState<string | null>(null)
  const [cleanupFailed, setCleanupFailed] = useState(false)
  const [clearId, setClearId] = useState<string | null>(null)
  const selected = profiles.find((p) => p.id === (selectedId ?? profileId)) ?? profiles[0]
  const selectedIndex = selected ? profiles.indexOf(selected) : -1
  const incognito = profileId === null
  const spaceId = useStore((s) => {
    const spaces = s.app?.spaces.filter(sp => sp.profileId === selected?.id && !sp.draft) ?? []
    const active = s.app?.windows[s.windowId]?.activeSpaceId ?? s.app?.lastSession.activeSpaceId
    return (spaces.find(sp => sp.id === active) ?? spaces[0])?.id
  })
  const open = (path: string): void => {
    if (spaceId && profileId) invoke('tab.new', { url: 'openarc://browser-settings/' + path, spaceId })
  }
  const previous = useRef(profiles)
  useEffect(() => {
    if (selectedId && previous.current.some(p => p.id === selectedId) && !profiles.some(p => p.id === selectedId)) {
      setSelectedId(profiles[0]?.id ?? null)
      setMode(null)
      setClearId(null)
      setDeleteId(null)
    }
    previous.current = profiles
  }, [profiles, selectedId])

  const create = async (name: string): Promise<void> => {
    setMode(null)
    const request = ++creation.current
    const id = await invoke('profile.new', { name })
    if (id && request === creation.current) setSelectedId(id)
  }

  return (
    <Pane className="flex h-full min-h-[380px] gap-2.5 max-[560px]:h-auto max-[560px]:flex-col">
      <div
        className="flex w-[200px] shrink-0 flex-col rounded-[10px] max-[560px]:h-[170px] max-[560px]:w-full"
        style={{
          background: 'var(--set-card)',
          border: '1px solid var(--oa-divider)'
        }}
      >
        <div className="px-3 pb-1.5 pt-2 text-[11.5px] font-medium oa-dim">Your Profiles</div>
        <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5">
          {profiles.map((p) => {
            const n = spaceCounts[p.id] ?? 0
            const active = p.id === selected?.id
            if (active && mode === 'rename') {
              return (
                <NameInput
                  key={p.id}
                  initial={p.name}
                  onSubmit={(name) => {
                    setMode(null)
                    if (name !== p.name) invoke('profile.rename', { profileId: p.id, name, previousName: p.name })
                  }}
                  onCancel={() => setMode(null)}
                />
              )
            }
            return (
              <button
                key={p.id}
                aria-pressed={active}
                className="flex h-[36px] w-full items-center gap-2 rounded-[7px] px-2 text-left text-[13px]"
                style={{ background: active ? 'var(--oa-active)' : undefined }}
                onClick={() => {
                  creation.current++
                  setSelectedId(p.id)
                  if (mode !== 'new') setMode(null)
                }}
                onDoubleClick={() => setMode('rename')}
              >
                <span className="min-w-0 flex-1 truncate">{p.name}</span>
                <span className="shrink-0 text-[11.5px] oa-dim">
                  {n} Space{n === 1 ? '' : 's'}
                </span>
              </button>
            )
          })}
          {mode === 'new' && <NameInput initial="" placeholder="Profile name" onSubmit={create} onCancel={() => setMode(null)} />}
        </div>
        <div className="flex h-[30px] shrink-0 items-center px-1" style={{ borderTop: '1px solid var(--oa-divider)' }}>
          <ToolButton title="New Profile" onClick={() => {
            creation.current++
            setMode('new')
          }}>
            <Plus size={14} />
          </ToolButton>
          <span className="h-3.5 w-px" style={{ background: 'var(--oa-divider)' }} />
          <ToolButton title="Delete Profile" disabled={!profileId || selectedIndex <= 0} onClick={() => {
            creation.current++
            setMode(null)
            setDeleteId(selected.id)
          }}>
            <Minus size={14} />
          </ToolButton>
          <span className="h-3.5 w-px" style={{ background: 'var(--oa-divider)' }} />
          <ToolButton title="Rename Profile" disabled={!selected} onClick={() => {
            creation.current++
            setMode('rename')
          }}>
            <Pencil size={13} />
          </ToolButton>
        </div>
      </div>

      <div className="min-w-0 flex-1 max-[560px]:flex-none">
        {cleanupFailed && <p className="mb-2 px-1 text-[12px]" role="alert">Some profile data couldn’t be removed. Restart OpenArc to retry cleanup.</p>}
        <p className="mb-3 px-1 text-[12px] leading-[16px] oa-dim">Each profile has its own history, logins, cookies, extensions and Auto-Archive timer. Search and download preferences apply to all profiles.</p>
        <Card>
          <Row label="Search engine">
            <Select
              value={settings.searchEngine}
              options={Object.entries(SEARCH_ENGINES).map(([k, v]) => [k as Settings['searchEngine'], v.name])}
              onChange={(searchEngine) => set({ searchEngine })}
              width={130}
            />
          </Row>
          <Row label="Manage search">
            <Button onClick={() => invoke('tab.new', { url: 'openarc://browser-settings/search' })}>Search Settings…</Button>
          </Row>
          <Row label="Include search engine suggestions">
            <Toggle value={settings.searchSuggestions} onChange={(searchSuggestions) => set({ searchSuggestions })} />
          </Row>
        </Card>
        <Card>
          <Row label="Archive tabs after" info="Inactive Today tabs in this profile move to the Archive automatically. Pinned tabs and Favorites stay open.">
            <Select
              value={selected?.archiveAfter ?? settings.archiveAfter}
              options={ARCHIVE_TIMES}
              disabled={!profileId || !selected}
              onChange={(archiveAfter) => selected && invoke('profile.setArchiveAfter', { profileId: selected.id, archiveAfter })}
              width={130}
            />
          </Row>
          <Row label="Download location">
            <Select
              value={settings.downloadPath ? 'custom' : 'downloads'}
              options={[...(settings.downloadPath ? [['custom', folderName(settings.downloadPath)] as ['custom', string]] : []), ['downloads', 'Downloads'], ['other', 'Other…']]}
              onChange={(v) => {
                if (v === 'downloads') set({ downloadPath: null })
                if (v === 'other') invoke('settings.chooseDownloadPath')
              }}
              width={130}
            />
          </Row>
          <Row label="Ask where to save each download">
            <Toggle value={settings.askWhereToSave} onChange={(askWhereToSave) => set({ askWhereToSave })} />
          </Row>
        </Card>
        <Caption>Your Data and Settings</Caption>
        {(incognito || !spaceId) && (
          <p className="mb-2 px-2.5 text-[12px] oa-dim">
            {incognito ? 'Open a regular window to manage profile data.' : 'Choose this profile for a Space to open its site settings.'}
          </p>
        )}
        <Card className="p-1">
          <LinkRow label="Privacy and Security" icon={<IconSquare icon={Lock} color="#0a84ff" />} disabled={!profileId || !spaceId} onClick={() => open('privacy')} />
          <LinkRow label="Passwords" icon={<IconSquare icon={KeyRound} color="#30b158" />} disabled={!profileId || !spaceId} onClick={() => open('autofill')} />
          <LinkRow label="Notifications" icon={<IconSquare icon={Bell} color="#ff9f0a" />} disabled={!profileId || !spaceId} onClick={() => open('privacy/content/notifications')} />
          <LinkRow label="Clear Browsing Data" icon={<IconSquare icon={Trash} color="#e5484d" />} disabled={!profileId || !selected} onClick={() => {
            creation.current++
            setClearId(selected.id)
          }} />
          <LinkRow label="Downloads" icon={<IconSquare icon={Download} color="#0a84ff" />} onClick={() => invoke('command.run', { id: 'library.downloads' })} />
        </Card>
      </div>
      {selected && clearId === selected.id && <ClearDataSheet profileId={selected.id} profileName={selected.name} onClose={() => setClearId(id => id === selected.id ? null : id)} />}
      {selected && deleteId === selected.id && selectedIndex > 0 && profileId && (
        <DeleteProfileSheet
          profileId={selected.id}
          name={selected.name}
          fallback={profiles[0].name}
          manage={spaceId ? () => open('autofill') : undefined}
          onClose={() => setDeleteId(null)}
          onDeleted={failed => {
            // Partition cleanup can finish after the next profile's sheet opens.
            if (failed) setCleanupFailed(true)
            setDeleteId(id => id === selected.id ? null : id)
            setSelectedId(id => id === selected.id ? profiles[0].id : id)
          }}
        />
      )}
    </Pane>
  )
}

function ToolButton({ title, disabled, onClick, children }: { title: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button
      title={title}
      aria-label={title}
      disabled={disabled}
      className="flex h-[24px] w-[28px] items-center justify-center rounded-[5px] oa-dim hover:bg-[var(--oa-hover)] disabled:opacity-35"
      onClick={onClick}
    >
      {children}
    </button>
  )
}

function NameInput({
  initial,
  placeholder,
  onSubmit,
  onCancel
}: {
  initial: string
  placeholder?: string
  onSubmit: (name: string) => void
  onCancel: () => void
}): React.JSX.Element {
  const [value, setValue] = useState(initial)
  const original = useRef(initial)
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])
  const finish = (submit: boolean): void => {
    if (done.current) return
    done.current = true
    const name = value.trim()
    if (submit && name && name !== initial && name !== original.current) onSubmit(name)
    else onCancel()
  }
  return (
    <input
      ref={ref}
      value={value}
      placeholder={placeholder}
      aria-label={placeholder ?? 'Profile name'}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') finish(true)
        if (e.key === 'Escape') finish(false)
      }}
      onBlur={() => finish(initial === original.current)}
      className="h-[36px] w-full rounded-[7px] px-2 text-[13px] outline-none"
      style={{
        background: 'var(--set-control)',
        boxShadow: `0 0 0 2px color-mix(in srgb, var(--set-accent) 55%, transparent)`,
        color: 'var(--oa-text)'
      }}
    />
  )
}

function DeleteProfileSheet({ profileId, name, fallback, manage, onClose, onDeleted }: {
  profileId: string
  name: string
  fallback: string
  manage?: () => void
  onClose: () => void
  onDeleted: (cleanupFailed: boolean) => void
}): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Exclude<ActionResult<'profile.delete'>, void> | 'failed'>()
  const remove = async (): Promise<void> => {
    setBusy(true)
    try {
      const result = await invoke('profile.delete', { profileId })
      if (result && result !== 'cleanup') setError(result)
      else onDeleted(result === 'cleanup')
    } catch {
      setError('failed')
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet title="Delete Profile" onClose={() => !busy && onClose()}>
      <div className="mb-4 space-y-2 text-[12px] leading-[16px] [overflow-wrap:anywhere]">
        <p>Delete “{name}”? Its Spaces, tabs and Favorites will move to “{fallback}”.</p>
        <p className="oa-dim">This permanently removes its history, archived tabs, site data, permissions, extensions, saved addresses, payment cards and download history. Downloaded files stay on your Mac.</p>
        {error && (
          <p role="alert">
            {error === 'passkeys' && (manage
              ? 'This profile has saved passkeys. Make sure you can sign in another way before removing them.'
              : 'This profile has saved passkeys. Assign it to a Space to manage them in Passwords.')}
            {error === 'incognito' && 'Close this profile’s Incognito windows before deleting it.'}
            {error === 'downloads' && 'Finish or cancel this profile’s downloads before deleting it.'}
            {error === 'vault' && 'OpenArc couldn’t verify this profile’s passkeys or autofill data. Check access to your saved data and try again.'}
            {error === 'storage' && 'This profile’s storage is linked, shared or inaccessible. OpenArc can’t safely delete it.'}
            {error === 'failed' && 'OpenArc couldn’t finish deleting this profile. Please try again.'}
          </p>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <Button disabled={busy} onClick={onClose}>Cancel</Button>
        {error === 'passkeys' ? (
          manage && <Button onClick={() => {
            onClose()
            manage()
          }}>Manage Passkeys</Button>
        ) : <Button tone="danger" disabled={busy} onClick={remove}>Delete</Button>}
      </div>
    </Sheet>
  )
}

type ClearKey = 'history' | 'archive' | 'cache' | 'cookies'

function ClearDataSheet({ profileId, profileName, onClose }: { profileId: string; profileName: string; onClose: () => void }): React.JSX.Element {
  const [picked, setPicked] = useState<Record<ClearKey, boolean>>({
    history: true,
    archive: false,
    cache: true,
    cookies: false
  })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const items: [ClearKey, string][] = [
    ['history', 'History'],
    ['archive', 'Archived tabs'],
    ['cache', 'Cached files'],
    ['cookies', 'Cookies and site data']
  ]
  const what = (Object.keys(picked) as ClearKey[]).filter((k) => picked[k]).flatMap((k) => (k === 'cookies' ? (['cookies', 'siteData'] as const) : [k]))
  return (
    <Sheet title="Clear Browsing Data" onClose={() => !busy && onClose()}>
      <p className="mb-2 text-[12px] leading-[16px] oa-dim">Choose what to remove from the “{profileName}” profile. This can’t be undone.</p>
      {(picked.history || picked.archive) && <p className="mb-2 text-[12px] oa-dim">Clearing history or archived tabs also removes sidebar recovery points for this profile.</p>}
      <fieldset disabled={busy} className="mb-4">
        {items.map(([k, label]) => (
          <Checkbox key={k} label={label} value={picked[k]} onChange={(v) => setPicked((p) => ({ ...p, [k]: v }))} />
        ))}
      </fieldset>
      {error && <p className="mb-3 text-[12px]" role="alert">Some browsing data couldn’t be cleared. Try again.</p>}
      <div className="flex justify-end gap-2">
        <Button disabled={busy} onClick={onClose}>Cancel</Button>
        <Button
          tone="danger"
          disabled={busy || !what.length}
          onClick={async () => {
            setBusy(true)
            setError(false)
            try {
              await invoke('profile.clearData', { profileId, what })
              onClose()
            } catch {
              setError(true)
              setBusy(false)
            }
          }}
        >
          {busy ? 'Clearing…' : 'Clear Data'}
        </Button>
      </div>
    </Sheet>
  )
}
