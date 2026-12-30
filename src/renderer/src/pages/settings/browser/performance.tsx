import { useEffect, useRef, useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { TabMemoryEntry } from '@shared/types'
import { hostOf } from '@shared/urls'
import { Favicon } from '../../../components/Favicon'
import { invoke } from '../../../lib/api'
import { Button, Checkbox, Dialog, Empty, formatMB, Group, IconButton, plural, RadioGroup, Row, SEP, set, TextField, ToggleRow, type PageProps } from './kit'

type Mode = 'moderate' | 'balanced' | 'maximum' | 'custom'

/** Memory Saver modes map onto OpenArc's tab unloading time. */
const MODE_MINUTES: Record<Exclude<Mode, 'custom'>, number> = { moderate: 240, balanced: 60, maximum: 15 }

const duration = (minutes: number): string => (minutes >= 60 && minutes % 60 === 0 ? plural(minutes / 60, 'hour') : plural(minutes, 'minute'))

/** "https://www.Example.com/path" → "example.com"; null when it isn't a site. */
function normalizeSite(input: string): string | null {
  const s = input.trim().toLowerCase()
  if (!s) return null
  let host = ''
  try {
    host = new URL(s.includes('://') ? s : `https://${s}`).hostname
  } catch {
    return null
  }
  host = host.replace(/^(\*\.|www\.)/, '')
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) || host === 'localhost' ? host : null
}

export function PerformancePage({ settings }: PageProps): React.JSX.Element {
  const [adding, setAdding] = useState(false)
  const minutes = settings.hibernateAfterMinutes
  const mode: Mode = (Object.keys(MODE_MINUTES) as Exclude<Mode, 'custom'>[]).find((m) => MODE_MINUTES[m] === minutes) ?? 'custom'
  const sites = settings.keepActiveSites

  return (
    <>
      <Group title="General">
        <Row label="Always keep these sites active" sub="Sites you add will always stay active and memory won’t be freed up from them">
          <Button onClick={() => setAdding(true)}>Add</Button>
        </Row>
        {sites.map((site) => (
          <div key={site} className="flex min-h-[44px] items-center gap-5 pl-10 pr-5">
            <Favicon url={`https://${site}`} size={16} />
            <span className="min-w-0 flex-1 truncate">{site}</span>
            <IconButton title={`Remove ${site}`} onClick={() => set({ keepActiveSites: sites.filter((s) => s !== site) })}>
              <Trash2 size={18} />
            </IconButton>
          </div>
        ))}
        {!sites.length && <Empty>No sites added</Empty>}
      </Group>
      <Group title="Memory">
        <ToggleRow
          label="Memory Saver"
          sub="OpenArc frees up memory from inactive tabs. This gives active tabs and other apps more computer resources and keeps OpenArc fast. Your inactive tabs automatically become active again when you go back to them."
          keywords="Unload inactive tabs, Hibernate, Sleeping tabs"
          value={minutes > 0}
          onChange={(on) => set({ hibernateAfterMinutes: on ? MODE_MINUTES.balanced : 0 })}
        />
        {minutes > 0 && (
          <RadioGroup
            sep={false}
            value={mode}
            onChange={(m) => m !== 'custom' && set({ hibernateAfterMinutes: MODE_MINUTES[m] })}
            options={[
              { value: 'moderate', label: 'Moderate', sub: `Get moderate memory savings. Your tabs become inactive after ${duration(MODE_MINUTES.moderate)}.` },
              { value: 'balanced', label: 'Balanced (recommended)', sub: `Get balanced memory savings. Your tabs become inactive after ${duration(MODE_MINUTES.balanced)}.` },
              { value: 'maximum', label: 'Maximum', sub: `Get maximum memory savings. Your tabs become inactive after ${duration(MODE_MINUTES.maximum)}.` },
              ...(mode === 'custom' ? [{ value: 'custom' as const, label: 'Custom', sub: `Your tabs become inactive after ${duration(minutes)}.` }] : [])
            ]}
          />
        )}
      </Group>
      <Group title="Memory usage">
        <TabMemory />
      </Group>
      {adding && <AddSiteDialog existing={sites} onClose={() => setAdding(false)} />}
    </>
  )
}

function AddSiteDialog({ existing, onClose }: { existing: string[]; onClose: () => void }): React.JSX.Element {
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [open, setOpen] = useState<string[]>([])
  useEffect(() => {
    void invoke('browser.tabMemory').then(({ tabs }) => {
      const sites = new Set(tabs.filter((t) => /^https?:/.test(t.url)).map((t) => hostOf(t.url)))
      setOpen([...sites].filter((h) => !existing.includes(h)).sort())
    })
  }, [existing])
  const typed = normalizeSite(text)
  const additions = [...new Set([...(typed ? [typed] : []), ...picked])].filter((s) => !existing.includes(s))
  const add = (): void => {
    if (!additions.length) return
    set({ keepActiveSites: [...existing, ...additions] })
    onClose()
  }
  return (
    <Dialog
      title="Add site"
      onClose={onClose}
      buttons={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button primary disabled={!additions.length || (!!text.trim() && !typed)} onClick={add}>
            Add
          </Button>
        </>
      }
    >
      <div className="pb-1.5" style={{ color: 'var(--cr-text2)' }}>
        Site
      </div>
      <TextField value={text} onChange={setText} placeholder="example.com" autoFocus invalid={!!text.trim() && !typed} onEnter={add} label="Site" />
      {open.length > 0 && (
        <>
          <div className="pb-1 pt-5 font-medium">Current sites</div>
          <div className="max-h-[240px] overflow-y-auto">
            {open.map((host) => (
              <Checkbox
                key={host}
                label={
                  <span className="flex items-center gap-3">
                    <Favicon url={`https://${host}`} size={16} />
                    {host}
                  </span>
                }
                value={picked.includes(host)}
                onChange={(v) => setPicked((p) => (v ? [...p, host] : p.filter((h) => h !== host)))}
              />
            ))}
          </div>
        </>
      )}
    </Dialog>
  )
}

function TabMemory(): React.JSX.Element {
  const panel = useRef<HTMLDivElement>(null)
  const [data, setData] = useState<{ tabs: TabMemoryEntry[]; appMB: number } | null>(null)
  const refresh = (): void => void invoke('browser.tabMemory').then(setData)

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    let visible = false
    const sync = (): void => {
      clearInterval(timer)
      if (!panel.current || !visible || document.visibilityState !== 'visible') return
      refresh()
      timer = setInterval(refresh, 2000)
    }
    // Settings search mounts every section. Only poll process metrics while this card is visible.
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      sync()
    })
    observer.observe(panel.current!)
    document.addEventListener('visibilitychange', sync)
    return () => {
      clearInterval(timer)
      observer.disconnect()
      document.removeEventListener('visibilitychange', sync)
    }
  }, [])

  const tabsMB = data ? [...new Map(data.tabs.map((t) => [t.pid, t.memoryMB])).values()].reduce((a, b) => a + b, 0) : 0
  const background = data?.tabs.filter((t) => !t.sleepBlocker).length ?? 0
  const unload = async (tabId?: string): Promise<void> => {
    await invoke('browser.unloadTab', { tabId })
    refresh()
  }

  return (
    <div ref={panel}>
      <Row
        className="max-[520px]:flex-wrap max-[520px]:[&>span:last-child]:w-full"
        label="Tabs using memory"
        sub={data ? `${plural(data.tabs.length, 'loaded tab')} using ${formatMB(tabsMB)}. OpenArc uses ${formatMB(data.appMB)} in total.` : 'Measuring…'}
        keywords="RAM, CPU, Processes, Unload tabs"
      >
        <Button disabled={!background} onClick={() => unload()}>
          Unload background tabs
        </Button>
      </Row>
      {data?.tabs.map((t) => {
        const status = t.visible ? 'Visible' : t.audible ? 'Playing' : t.sleepBlocker ? 'Kept active' : ''
        return (
          <div key={t.tabId} className={`flex min-h-[48px] items-center gap-4 px-5 max-[520px]:flex-wrap max-[520px]:gap-2 max-[520px]:py-2 ${SEP}`}>
            <Favicon src={t.favicon} url={t.url} size={16} />
            <span className="min-w-0 flex-1 truncate max-[520px]:basis-[calc(100%_-_24px)]">{t.title}</span>
            {status && (
              <span className="shrink-0 text-[12px]" style={{ color: 'var(--cr-text2)' }}>
                {status}
              </span>
            )}
            <span className="w-[64px] shrink-0 text-right tabular-nums">{formatMB(t.memoryMB)}</span>
            <span className="w-[40px] shrink-0 text-right tabular-nums" style={{ color: 'var(--cr-text2)' }}>
              {Math.round(t.cpu)}%
            </span>
            <Button disabled={t.visible} onClick={() => unload(t.tabId)}>
              Unload
            </Button>
          </div>
        )
      })}
    </div>
  )
}
