import { useLayoutEffect, useRef, useState } from 'react'
import { CircleCheck, Compass, Globe } from 'lucide-react'
import type { ImportSource } from '@shared/actions'
import type { Settings } from '@shared/types'
import { invoke } from '../../lib/api'
import { useStore } from '../../lib/store'
import { IMPORT_NAMES, IMPORT_SOURCES, SPACE_MERGE, ImportConfirmPanel, StorageFailures, ImportPrivateData, ImportProfileField, isArcSource, supportsPrivateImport, useImportProfiles, type ImportKind } from '../../components/ImportProfiles'
import { ACCENT, Button, Card, Pane, Row, Sheet, Toggle } from './ui'

const SOURCE_COLORS: Record<ImportSource, string> = { arc: '#fc4c64', arcmod: '#fc4c64', chrome: '#4285f4', safari: '#1a9bf0', brave: '#fb542b', edge: '#0f9d8f' }

const set = (patch: Partial<Settings>): void => {
  invoke('settings.update', patch)
}

export function GeneralPane({
  settings,
  profileId,
  onOpenProfiles,
  onOpenLinks,
  importOpen,
  setImportOpen
}: {
  settings: Settings
  profileId: string | null
  onOpenProfiles: () => void
  onOpenLinks: () => void
  importOpen: boolean
  setImportOpen: (v: boolean) => void
}): React.JSX.Element {
  const updates = useStore((s) => s.app?.hasUpdateFeed)
  const isDefault = useStore((s) => s.app?.isDefaultBrowser ?? false)
  return (
    <Pane>
      <Card>
        {updates && (
          <Row label="Automatically update my OpenArc" info="OpenArc checks for new versions in the background and installs them the next time it restarts.">
            <Toggle value={settings.autoUpdate} onChange={(autoUpdate) => set({ autoUpdate })} />
          </Row>
        )}
        <Row label="Warn before quitting">
          <Toggle value={settings.warnBeforeQuit} onChange={(warnBeforeQuit) => set({ warnBeforeQuit })} />
        </Row>
        <Row label="Previews" description="Peek and Little OpenArc link behaviour.">
          <Button onClick={onOpenLinks}>Previews Settings…</Button>
        </Row>
      </Card>
      <Card>
        <Row label={<span className="block max-w-[330px]">Manage your default search engine, Auto-Archive, and downloads in Profile Settings.</span>}>
          <Button onClick={onOpenProfiles}>Profile Settings…</Button>
        </Row>
      </Card>
      <Card>
        <Row label="Default browser" description={isDefault ? undefined : 'Links from other apps open in your current default browser.'}>
          {isDefault ? (
            <span className="flex items-center gap-1.5 text-[12.5px] oa-dim">
              <CircleCheck size={14} strokeWidth={2} style={{ color: ACCENT }} />
              OpenArc is your default browser
            </span>
          ) : (
            <Button onClick={() => invoke('app.setDefaultBrowser')}>Set as Default</Button>
          )}
        </Row>
        <Row label="Import from another browser" description={profileId ? 'Bring over Spaces, tabs, active logins, website data, history and passwords.' : 'Import in a regular window.'}>
          <Button disabled={!profileId} onClick={() => setImportOpen(true)}>Import…</Button>
        </Row>
      </Card>
      {profileId && importOpen && <ImportSheet key={profileId} profileId={profileId} onClose={() => setImportOpen(false)} />}
    </Pane>
  )
}

function ImportSheet({ profileId, onClose }: { profileId: string; onClose: () => void }): React.JSX.Element {
  const profiles = useStore(s => s.app?.profiles)?.filter(p => p.partition.startsWith('persist:')) ?? []
  const profile = profiles.find(p => p.id === profileId) ?? profiles[0]
  const [importing, setImporting] = useState<ImportSource | null>(null)
  const picker = useImportProfiles(!!importing, [], true)
  const { busy } = picker
  const [result, setResult] = useState<string | null>(null)
  const status = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    if (!picker.failures.length) status.current?.scrollIntoView({ block: 'nearest' })
  }, [result, picker.failures.length])
  const forSource = (source: ImportSource): ImportKind[] =>
    supportsPrivateImport(source)
      ? ['bookmarks', 'history', ...(isArcSource(source) ? (['settings'] as const) : []), 'cookies', 'siteData', 'passwords']
      : ['bookmarks', 'history']

  const run = async (source: ImportSource, name: string): Promise<void> => {
    if (busy) return
    setImporting(source)
    setResult(null)
    try {
      const response = await picker.run(source, name, forSource(source))
      if (response) setResult(response.summary)
    } catch (e) {
      setResult(String((e as Error)?.message ?? e))
    } finally {
      setImporting(null)
    }
  }

  const runConfirmed = async (quitFirst = false): Promise<void> => {
    if (busy || !picker.confirm) return
    setImporting(picker.confirm.source)
    setResult(null)
    try {
      const response = await picker.confirmImport(quitFirst)
      if (response) setResult(response.summary)
    } catch (e) {
      setResult(String((e as Error)?.message ?? e))
    } finally {
      setImporting(null)
    }
  }

  return (
    <Sheet
      wide
      title={picker.confirm ? `Bring your ${picker.confirm.name} to OpenArc` : 'Import from another browser'}
      onClose={() => !busy && (picker.choice || picker.confirm ? picker.cancel() : onClose())}
    >
      <div className="-mr-4 min-h-0 flex-1 overflow-y-auto pr-4">
        {!picker.confirm && (
          <p className="mb-3 text-[12px] leading-[17px] oa-dim">
            {picker.choice
              ? 'Bookmarks become a pinned folder in your current Space. History, logins and website data go into the profile for this Space.'
              : `Arc and ArcMod import every profile into its matching OpenArc profile. ${SPACE_MERGE}`}
          </p>
        )}
        <ImportProfileField picker={picker} />
        <ImportConfirmPanel picker={picker} hideHeading flat />
        <div className={picker.choice || picker.confirm ? 'hidden' : 'grid grid-cols-2 gap-2'}>
          {IMPORT_SOURCES.map(id => {
            const name = id === 'edge' ? 'Edge' : IMPORT_NAMES[id]
            const Icon = id === 'safari' ? Compass : Globe
            return (
              <button
                key={id}
                title={id === 'safari' ? 'Safari may require Full Disk Access' : undefined}
                disabled={busy}
                className="flex h-[38px] [@media(max-height:480px)]:h-[34px] items-center gap-2.5 rounded-[10px] px-3 text-[13px] font-medium hover:bg-[var(--oa-hover)] disabled:opacity-50"
                style={{
                  background: 'var(--set-control)',
                  boxShadow: 'var(--set-control-shadow)'
                }}
                onClick={() => run(id, name)}
              >
                <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full" style={{ background: SOURCE_COLORS[id] }}>
                  <Icon size={12} strokeWidth={2.2} color="#fff" />
                </span>
                {importing === id ? (picker.inspecting ? 'Checking…' : 'Importing…') : name}
              </button>
            )
          })}
        </div>
        {profile && <ImportPrivateData picker={picker} profile={profile} destinations={profiles} onResult={setResult} />}
        {result && <p ref={status} role="status" className="mt-2.5 text-[12px] leading-[16px] oa-dim [overflow-wrap:anywhere]">{result}</p>}
        <StorageFailures picker={picker} />
      </div>
      <div className="mt-3 flex shrink-0 flex-wrap justify-end gap-2 border-t border-[var(--oa-divider)] pt-3">
        {picker.confirm ? (
          <>
            <Button disabled={busy} onClick={picker.cancel}>Back</Button>
            {picker.confirm.preview.sourceRunning && picker.confirm.what.includes('siteData') ? (
              <>
                <Button disabled={picker.disabled} onClick={() => runConfirmed(false)}>
                  {importing && !picker.quittingSource ? 'Importing…' : 'Import Anyway'}
                </Button>
                <Button tone="accent" disabled={picker.disabled} onClick={() => runConfirmed(true)}>
                  {picker.quittingSource ? `Closing ${IMPORT_NAMES[picker.confirm.source]}…` : importing ? 'Importing…' : `Quit ${IMPORT_NAMES[picker.confirm.source]} & Import`}
                </Button>
              </>
            ) : (
              <Button tone="accent" disabled={picker.disabled} onClick={() => runConfirmed(false)}>
                {importing ? 'Importing…' : 'Import'}
              </Button>
            )}
          </>
        ) : picker.choice ? (
          <>
            <Button disabled={busy} onClick={picker.cancel}>Back</Button>
            <Button tone="accent" disabled={picker.disabled} onClick={() => picker.choice && run(picker.choice.source, picker.choice.name)}>
              {picker.inspecting ? 'Checking…' : busy ? 'Importing…' : 'Continue'}
            </Button>
          </>
        ) : (
          <>
            {picker.restartNeeded && <Button tone="accent" disabled={busy} onClick={picker.relaunch}>Restart OpenArc to Finish</Button>}
            <Button tone={picker.restartNeeded ? undefined : 'accent'} disabled={busy} onClick={onClose}>Done</Button>
          </>
        )}
      </div>
    </Sheet>
  )
}
