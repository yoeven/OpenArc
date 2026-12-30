import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, useIsPresent } from 'motion/react'
import { ArrowRight, Check } from 'lucide-react'
import { THEME_PRESETS, resolveTheme, type ResolvedTheme } from '@shared/theme'
import type { Settings, SpaceTheme } from '@shared/types'
import type { ImportSource } from '@shared/actions'
import { acceleratorFor, formatAccelerator } from '@shared/commands'
import { invoke } from '../lib/api'
import { useReducedMotion } from '../lib/reducedMotion'
import { activeTabIdOf, useActiveSpace, useStore } from '../lib/store'
import { AppIcon } from '../components/AppIcon'
import { IMPORT_NAMES, IMPORT_SOURCES, defaultKinds, importPlaces, SPACE_MERGE, ImportConfirmPanel, StorageFailures, ImportPrivateData, ImportProfileField, isArcSource, useImportProfiles, type ImportRunResponse } from '../components/ImportProfiles'

type Step = NonNullable<Settings['onboarding']>['step']
const STEPS: Step[] = ['welcome', 'theme', 'import', 'default', 'tips']

function progressOf(settings: Settings | undefined): NonNullable<Settings['onboarding']> {
  const value = settings?.onboarding
  return {
    step: value && STEPS.includes(value.step) ? value.step : 'welcome',
    imported: Array.isArray(value?.imported) ? value.imported : []
  }
}

const WELCOME_BG = '#f3f5f4'
const INK = '#101214'
const EASE = [0.2, 0.8, 0.2, 1] as const
const STEP_TRANSITION = { duration: 0.2, ease: EASE }
const BG_TRANSITION = { duration: 0.22, ease: 'easeOut' } as const
const FADE_IN = { opacity: 0 }
const FADE_SHOWN = { opacity: 1 }
const STEP_INITIAL = { opacity: 0, y: 8 }
const STEP_ANIMATE = { opacity: 1, y: 0 }
const STEP_EXIT = { opacity: 0, y: -8 }

function matchPreset(theme: SpaceTheme | undefined): number {
  if (!theme || theme.arc) return -1
  return THEME_PRESETS.findIndex((p) => p.mode === theme.mode && p.grain === theme.grain && p.intensity === theme.intensity && p.colors.length === theme.colors.length && p.colors.every((c, i) => c.toLowerCase() === theme.colors[i]?.toLowerCase()))
}

// The icon's foil, spread across the window in soft washes like Arc's welcome page.
const FOIL = [
  { color: '255,185,198', left: '48%', top: '-38%', size: '86vmax', x: [0, -40, 24, 0], y: [0, 26, -18, 0], duration: 26 },
  { color: '159,230,210', left: '-26%', top: '-30%', size: '78vmax', x: [0, 34, -20, 0], y: [0, 20, 36, 0], duration: 31 },
  { color: '142,172,246', left: '-22%', top: '42%', size: '74vmax', x: [0, 30, 48, 0], y: [0, -30, 10, 0], duration: 29 },
  { color: '134,223,180', left: '52%', top: '38%', size: '76vmax', x: [0, -36, 18, 0], y: [0, -22, 16, 0], duration: 34 }
]
const GRAIN = `url("data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0.5 0"/></filter><rect width="180" height="180" filter="url(#n)"/></svg>')}")`

function Foil(): React.JSX.Element {
  const reduced = useReducedMotion()
  return (
    <div aria-hidden="true" data-foil className="pointer-events-none absolute inset-0 overflow-hidden">
      {FOIL.map(b => (
        <motion.div
          key={b.color}
          className="absolute rounded-full"
          style={{ left: b.left, top: b.top, width: b.size, height: b.size, background: `radial-gradient(circle, rgba(${b.color},0.95) 0%, rgba(${b.color},0.5) 38%, rgba(${b.color},0) 70%)`, willChange: 'transform' }}
          animate={reduced ? { x: 0, y: 0 } : { x: b.x, y: b.y }}
          transition={reduced ? { duration: 0 } : { duration: b.duration, repeat: Infinity, ease: 'easeInOut' }}
        />
      ))}
      <div className="absolute inset-0" style={{ background: 'radial-gradient(58% 52% at 50% 48%, rgba(255,255,255,0.82) 0%, rgba(255,255,255,0.45) 55%, rgba(255,255,255,0) 100%)' }} />
      <div className="absolute inset-0 opacity-[0.16] mix-blend-soft-light" style={{ backgroundImage: GRAIN }} />
    </div>
  )
}

const MOCK_TABS = [44, 58, 36, 50, 40]

const MockWindow = memo(function MockWindow({ t }: { t: ResolvedTheme }): React.JSX.Element {
  return (
    <div
      className="flex h-[236px] w-[420px] shrink-0 overflow-hidden rounded-[14px] p-1.5 text-left"
      style={{ maxHeight: '35vh', scrollSnapAlign: 'start', background: t.background, boxShadow: `0 18px 48px rgba(0,0,0,${t.dark ? 0.45 : 0.18}), 0 0 0 1px ${t.dark ? 'rgba(255,255,255,0.1)' : 'rgba(0,0,0,0.08)'}` }}
    >
      <div className="flex w-[128px] shrink-0 flex-col gap-2 px-1.5 pt-1">
        <div className="flex gap-1">
          {['#ff5f57', '#febc2e', '#28c840'].map((c) => (
            <span key={c} className="h-2 w-2 rounded-full" style={{ background: c }} />
          ))}
        </div>
        <div className="flex h-[18px] items-center rounded-[6px] px-1.5" style={{ background: t.pill }}>
          <span className="h-1 w-14 rounded-full" style={{ background: t.textDim }} />
        </div>
        <div className="grid grid-cols-3 gap-1">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex h-[24px] items-center justify-center rounded-[6px]" style={{ background: t.tile }}>
              <span className="h-2 w-2 rounded-[3px]" style={{ background: t.textDim }} />
            </div>
          ))}
        </div>
        <div className="h-px" style={{ background: t.divider }} />
        <div className="flex flex-col gap-0.5">
          {MOCK_TABS.map((w, i) => (
            <div key={i} className="flex h-[20px] items-center gap-1.5 rounded-[6px] px-1.5" style={i === 1 ? { background: t.active } : undefined}>
              <span className="h-2 w-2 shrink-0 rounded-[3px]" style={{ background: i === 1 ? t.text : t.textDim, opacity: 0.7 }} />
              <span className="h-1 rounded-full" style={{ width: w, background: i === 1 ? t.text : t.textDim, opacity: i === 1 ? 0.8 : 0.6 }} />
            </div>
          ))}
        </div>
      </div>
      <div className="ml-1 flex flex-1 flex-col gap-2 rounded-[10px] bg-white p-4" style={{ boxShadow: '0 1px 3px rgba(0,0,0,0.12)' }}>
        <span className="h-2.5 w-28 rounded-full bg-neutral-300" />
        <span className="h-1.5 w-full rounded-full bg-neutral-200" />
        <span className="h-1.5 w-[85%] rounded-full bg-neutral-200" />
        <span className="h-1.5 w-[70%] rounded-full bg-neutral-200" />
        <div className="mt-2 h-14 w-full rounded-[8px] bg-neutral-100" />
        <span className="h-1.5 w-[60%] rounded-full bg-neutral-200" />
      </div>
    </div>
  )
})

function StepBody({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <section
      tabIndex={-1}
      className="min-h-0 overflow-y-auto overscroll-contain p-4 outline-none"
      style={{ margin: '-1rem', width: 'calc(100% + 2rem)', scrollPaddingBlock: '1rem', scrollSnapType: 'y proximity', maskImage: 'linear-gradient(transparent, black 1rem, black calc(100% - 1rem), transparent)' }}
    >
      <div className="flex flex-col items-center gap-6 [@media(max-height:480px)]:gap-2">{children}</div>
    </section>
  )
}

function StepFrame({ children }: { children: React.ReactNode }): React.JSX.Element {
  const isPresent = useIsPresent()
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (!isPresent || !frame.current) return
    const target = frame.current.querySelector('section') ?? frame.current
    target.focus({ preventScroll: true })
  }, [isPresent])
  return (
    <motion.div
      ref={frame}
      tabIndex={-1}
      initial={STEP_INITIAL}
      animate={STEP_ANIMATE}
      exit={STEP_EXIT}
      transition={STEP_TRANSITION}
      inert={!isPresent}
      className="absolute inset-x-0 flex flex-col items-center outline-none"
      style={{ insetBlock: '3.5rem', pointerEvents: isPresent ? 'auto' : 'none', willChange: 'transform, opacity' }}
    >
      {children}
    </motion.div>
  )
}

export function Onboarding(): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const { step, imported: completed } = progressOf(useStore((s) => s.app?.settings))
  const [imported, setImported] = useState<string | null>(null)
  const status = useRef<HTMLParagraphElement>(null)
  const [action, setPending] = useState<ImportSource | 'default' | 'finish' | null>(null)
  const picker = useImportProfiles(!!action, completed)
  useLayoutEffect(() => {
    if (imported && !picker.failures.length) status.current?.scrollIntoView({ block: 'nearest' })
  }, [imported, step, picker.failures.length])
  const pending = picker.retrying ?? (picker.importingAppearance ? 'appearance' : action)
  const [error, setError] = useState('')
  const space = useActiveSpace()
  const profile = useStore(s => s.app?.profiles.find(p => p.id === space?.profileId))
  const systemDark = useStore((s) => s.systemDark)
  const reduced = useReducedMotion()
  const shortcuts = useStore((s) => s.app?.settings.shortcuts) ?? {}
  const isDefault = useStore((s) => s.app?.isDefaultBrowser)
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  const move = (delta: -1 | 1): void => {
    const target = STEPS[STEPS.indexOf(step) + delta]
    if (pending || !target) return
    setError('')
    void invoke('settings.update', { onboarding: { step: target, imported: completed } })
      .catch(() => setError('Could not save your progress. Please try again.'))
  }
  const next = (): void => move(1)

  const spaceId = space?.id
  const spaceTheme = space?.theme
  const resolvedPresets = useMemo(() => THEME_PRESETS.map((t) => resolveTheme(t, systemDark)), [systemDark])
  const selected = matchPreset(spaceTheme)
  const preview = useMemo(() => (spaceTheme ? resolveTheme(spaceTheme, systemDark) : null), [spaceTheme, systemDark])

  const themed = step !== 'welcome' && preview ? preview : null
  const light = !themed?.dark
  const text = themed ? themed.text : INK
  const textDim = themed ? themed.textDim : 'rgba(16,18,20,0.66)'
  const background = themed ? themed.background : WELCOME_BG

  const pick = useCallback(
    (i: number): void => {
      setError('')
      if (spaceId) void invoke('space.update', { spaceId, theme: { ...THEME_PRESETS[i] } })
        .catch(() => setError('Could not apply this theme. Please try again.'))
    },
    [spaceId]
  )

  const presetTiles = useMemo(
    () =>
      resolvedPresets.map((r, i) => {
        const isSelected = selected === i
        return (
          <button
            key={i}
            aria-label={`Theme ${i + 1}`}
            aria-pressed={isSelected}
            className="relative h-16 w-24 overflow-hidden rounded-[14px] transition-transform hover:scale-[1.04]"
            style={{ background: r.background, boxShadow: isSelected ? `0 0 0 3px ${light ? '#111' : '#fff'}` : `0 0 0 1px ${light ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.15)'}` }}
            onClick={() => pick(i)}
          >
            <div className="absolute left-2 top-2 h-1.5 w-10 rounded-full" style={{ background: r.text, opacity: 0.5 }} />
            <div className="absolute left-2 top-5 h-1.5 w-14 rounded-full" style={{ background: r.text, opacity: 0.3 }} />
            {isSelected && <Check size={16} className="absolute bottom-2 right-2" style={{ color: r.text }} />}
          </button>
        )
      }),
    [resolvedPresets, selected, light, pick]
  )

  const finish = async (): Promise<void> => {
    if (pending) return
    setPending('finish')
    try {
      await invoke('settings.update', { onboarded: true, onboarding: undefined })
      if (!activeTabIdOf(useStore.getState())) await invoke('overlay.open', { kind: 'commandBar', mode: 'new' })
    } catch {
      setPending(null)
      setError('Could not finish setup. Please try again.')
    }
  }

  const requestDefault = async (): Promise<void> => {
    if (pending) return
    if (isDefault) return next()
    setPending('default')
    setError('')
    try {
      if (await invoke('app.setDefaultBrowser')) next()
      else setError('Your default browser is unchanged. Try again or choose Not now.')
    } catch {
      setError('Could not change your default browser. Try again or choose Not now.')
    } finally {
      setPending(null)
    }
  }

  const recordImport = async (response: ImportRunResponse | undefined): Promise<void> => {
    if (!response) return
    const { result: res, key } = response
    const created = res.spaces || res.bookmarks || res.tabs || res.cookies || res.passwords || res.siteDataProfiles || res.archivedTabs || res.extensions
    // Without Keychain access the sign-ins were skipped, so the source stays available to try again.
    if (!res.keychainDenied && (created || (!res.error && (res.mergedSpaces || res.history || res.settings || res.shortcuts)))) {
      const settings = useStore.getState().app?.settings
      if (settings && !settings.onboarded) {
        const current = progressOf(settings)
        await invoke('settings.update', { onboarding: { ...current, imported: [...new Set([...current.imported, key])] } })
      }
    }
    setImported(response.summary)
  }

  const runImport = async (source: ImportSource): Promise<void> => {
    if (pending || completed.includes(source)) return
    setPending(source)
    setError('')
    setImported(null)
    try {
      await recordImport(await picker.run(source, IMPORT_NAMES[source], defaultKinds(source)))
    } catch {
      setImported('Import failed. You can try again or import later from Settings.')
    } finally {
      setPending(null)
    }
  }

  const runConfirmedImport = async (quitFirst = false): Promise<void> => {
    if (pending || !picker.confirm) return
    setPending(picker.confirm.source)
    setError('')
    setImported(null)
    try {
      await recordImport(await picker.confirmImport(quitFirst))
    } catch {
      setImported('Import failed. You can try again or import later from Settings.')
    } finally {
      setPending(null)
    }
  }

  const primary = `flex items-center gap-2 rounded-[12px] px-5 py-2.5 text-[14px] font-semibold transition-transform active:scale-[0.97] ${light ? 'bg-[#111] text-white' : 'bg-white text-black'}`
  const secondary = `rounded-[12px] px-4 py-2.5 text-[13.5px] font-medium ${light ? 'text-black/60 hover:text-black' : 'text-white/70 hover:text-white'}`
  const surface = light ? 'bg-black/[0.06] hover:bg-black/10' : 'bg-white/10 hover:bg-white/15'
  const textStyle = { color: text }
  const dimStyle = { color: textDim }
  const back = <button disabled={!!pending} className={secondary} onClick={() => move(-1)}>Back</button>

  return (
    <dialog
      ref={dialog}
      closedby="none"
      aria-label="Set up OpenArc"
      className="no-drag fixed inset-0 m-0 h-full w-full max-w-none max-h-none overflow-hidden border-0 bg-transparent p-0 backdrop:bg-transparent"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return
        e.preventDefault()
        if (e.repeat || pending) return
        if (picker.choice || picker.confirm) picker.cancel()
        else move(-1)
      }}
    >
      <AnimatePresence initial={false}>
        <motion.div key={background} className="absolute inset-0" style={{ background }} initial={FADE_IN} animate={FADE_SHOWN} exit={FADE_IN} transition={BG_TRANSITION}>
          {background === WELCOME_BG && <Foil />}
        </motion.div>
      </AnimatePresence>
      <div className="drag absolute inset-x-0 top-0 z-10 h-10" />
      <AnimatePresence initial={false}>
        <StepFrame key={step}>
          <div className="my-auto flex max-h-full w-full max-w-[560px] flex-col items-center gap-6 px-8 py-2 text-center [overflow-wrap:anywhere]" style={textStyle}>
            {step === 'welcome' && (
              <>
                <motion.div
                  className="rounded-[27px] [@media(max-height:480px)]:hidden"
                  style={{ boxShadow: '0 22px 48px rgba(38,58,82,0.24), 0 3px 10px rgba(38,58,82,0.14)' }}
                  initial={reduced ? false : { scale: 0.86, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ type: 'spring', stiffness: 220, damping: 20 }}
                >
                  <AppIcon size={120} />
                </motion.div>
                <div className="mt-3">
                  <h1 className="text-[46px] font-extrabold leading-[1.05] tracking-[-0.035em]">Welcome to OpenArc</h1>
                  <p className="mx-auto mt-3.5 max-w-[400px] text-[16px] leading-[23px]" style={dimStyle}>A calmer way to use the internet. Your tabs, Spaces and favorite sites live together in one sidebar.</p>
                </div>
                <button className={`${primary} mt-2 px-6 py-3 text-[15px]`} onClick={next}>
                  Get started <ArrowRight size={16} />
                </button>
              </>
            )}
            {step === 'theme' && (
              <>
                <div>
                  <h1 className="text-[28px] font-bold tracking-tight">Pick a color for {completed.some(isArcSource) ? 'this' : 'your first'} Space</h1>
                  <p className="mt-2 text-[14px]" style={dimStyle}>
                    Each Space gets its own theme. To change it later, right-click the Space and choose Edit Theme Color.
                  </p>
                </div>
                <StepBody>
                  {preview && <MockWindow t={preview} />}
                  <div className="grid grid-cols-4 gap-3 [@media(max-height:640px)]:order-first" style={{ scrollSnapAlign: 'start' }}>{presetTiles}</div>
                </StepBody>
                <div className="flex gap-2">
                  {back}
                  <button className={primary} onClick={next}>
                    Continue <ArrowRight size={16} />
                  </button>
                </div>
              </>
            )}
            {step === 'import' && (
              <>
                {!picker.confirm && (
                  <div>
                    <h1 className="text-[28px] font-bold tracking-tight">Bring your stuff with you</h1>
                    <p className="mt-2 text-[14px] [@media(max-height:480px)]:text-[13px] [@media(max-height:480px)]:leading-[17px]" style={dimStyle}>
                      {picker.choice
                        ? importPlaces(picker.choice.source) + ' History, logins and website data go into the OpenArc profile for this Space.'
                        : `Bring Spaces, tabs, logins, website data, history and settings from Arc, ArcMod or another browser. ${SPACE_MERGE}`}
                    </p>
                  </div>
                )}
                <StepBody>
                  <ImportProfileField picker={picker} />
                  <ImportConfirmPanel picker={picker} />
                  <div className={picker.choice || picker.confirm ? 'hidden' : 'grid w-full grid-cols-2 gap-2'}>
                    {IMPORT_SOURCES.map(src => (
                      <button
                        key={src}
                        disabled={!!pending || completed.includes(src)}
                        className={`rounded-[12px] px-4 py-3 text-[14px] disabled:opacity-50 [@media(max-height:480px)]:py-1 ${isArcSource(src) ? 'font-semibold' : 'font-medium'} ${surface}`}
                        onClick={() => runImport(src)}
                      >
                        {pending === src ? (picker.inspecting ? 'Checking…' : 'Importing…') : completed.includes(src) ? `${IMPORT_NAMES[src]} imported` : IMPORT_NAMES[src]}
                      </button>
                    ))}
                  </div>
                  {profile && <ImportPrivateData picker={picker} profile={profile} onResult={setImported} />}
                  {imported && (
                    <p ref={status} role="status" className="max-w-full text-[13px] [overflow-wrap:anywhere]" style={dimStyle}>
                      {imported}
                    </p>
                  )}
                  <StorageFailures picker={picker} />
                </StepBody>
                {picker.confirm ? (
                  <div className="flex flex-wrap justify-center gap-2">
                    <button disabled={picker.busy} className={secondary} onClick={picker.cancel}>Back</button>
                    {picker.confirm.preview.sourceRunning && picker.confirm.what.includes('siteData') ? (
                      <>
                        <button disabled={picker.disabled} className={secondary} onClick={() => runConfirmedImport(false)}>
                          {pending && !picker.quittingSource ? 'Importing…' : 'Import Anyway'}
                        </button>
                        <button disabled={picker.disabled} className={primary} onClick={() => runConfirmedImport(true)}>
                          {picker.quittingSource ? `Closing ${IMPORT_NAMES[picker.confirm.source]}…` : pending ? 'Importing…' : `Quit ${IMPORT_NAMES[picker.confirm.source]} & Import`}
                        </button>
                      </>
                    ) : (
                      <button disabled={picker.disabled} className={primary} onClick={() => runConfirmedImport(false)}>
                        {pending ? 'Importing…' : 'Import'}
                      </button>
                    )}
                  </div>
                ) : picker.choice ? (
                  <div className="flex gap-2">
                    <button disabled={picker.busy} className={secondary} onClick={picker.cancel}>Back</button>
                    <button disabled={picker.disabled} className={primary} onClick={() => picker.choice && runImport(picker.choice.source)}>
                      {picker.inspecting ? 'Checking…' : pending ? 'Importing…' : 'Continue'}
                    </button>
                  </div>
                ) : (
                  <div className="flex gap-2">
                    {back}
                    {!completed.length && <button disabled={!!pending} className={secondary} onClick={next}>Skip</button>}
                    {picker.restartNeeded && (
                      <button disabled={!!pending} className={secondary} onClick={picker.relaunch}>Restart OpenArc</button>
                    )}
                    <button disabled={!!pending} className={primary} onClick={next}>
                      Continue <ArrowRight size={16} />
                    </button>
                  </div>
                )}
              </>
            )}
            {step === 'default' && (
              <>
                <div>
                  <h1 className="text-[28px] font-bold tracking-tight">Make OpenArc your default browser</h1>
                  <p className="mt-2 text-[14px]" style={dimStyle}>
                    Links from other apps open in Little OpenArc, a small window for quick lookups that you can move into a Space with one click.
                  </p>
                </div>
                <div className="flex gap-2">
                  {back}
                  <button disabled={!!pending} className={secondary} onClick={next}>
                    Not now
                  </button>
                  <button disabled={!!pending} className={primary} onClick={requestDefault}>
                    {pending === 'default' ? 'Checking…' : isDefault ? (
                      <>
                        <Check size={16} /> Already default
                      </>
                    ) : (
                      'Set as default'
                    )}
                  </button>
                </div>
              </>
            )}
            {step === 'tips' && (
              <>
                <div>
                  <h1 className="text-[28px] font-bold tracking-tight">A few shortcuts to start with</h1>
                </div>
                <StepBody>
                  <div className="grid w-full grid-cols-2 gap-2 text-left">
                    {[
                      ['Command Bar & new tab', acceleratorFor('tab.new', shortcuts)],
                      ['Hide or show the sidebar', acceleratorFor('sidebar.toggle', shortcuts)],
                      ['Pin the current tab', acceleratorFor('tab.pin', shortcuts)],
                      ['Copy the current URL', acceleratorFor('tab.copyUrl', shortcuts)],
                      ['Switch to a recent tab', acceleratorFor('tab.switcher', shortcuts)],
                      ['Little OpenArc window', acceleratorFor('littleArc.open', shortcuts)],
                      ['Split View', acceleratorFor('split.add', shortcuts)],
                      ['Switch Spaces', 'Ctrl+1']
                    ].filter(([, acc]) => acc).map(([label, acc]) => (
                      <div key={label} className={`flex items-center justify-between rounded-[10px] px-3 py-2.5 ${light ? 'bg-black/[0.05]' : 'bg-white/[0.07]'}`}>
                        <span className="text-[13px]" style={textStyle}>
                          {label}
                        </span>
                        <kbd className="text-[12px]" style={dimStyle}>
                          {formatAccelerator(acc)}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </StepBody>
                <div className="flex gap-2">
                  {back}
                  <button disabled={!!pending} className={primary} onClick={finish}>
                    Start browsing <ArrowRight size={16} />
                  </button>
                </div>
              </>
            )}
            {error && <p role="alert" className="text-[13px]">{error}</p>}
          </div>
        </StepFrame>
      </AnimatePresence>
      <div role="progressbar" aria-label="Setup progress" aria-valuenow={STEPS.indexOf(step) + 1} aria-valuemin={1} aria-valuemax={STEPS.length} className="pointer-events-none absolute inset-x-0 bottom-8 z-10 flex justify-center gap-1.5">
        {STEPS.map((s) => (
          <motion.span key={s} className="h-1.5 rounded-full" style={{ background: text }} animate={{ width: s === step ? 18 : 6, opacity: s === step ? 0.9 : 0.3 }} transition={STEP_TRANSITION} />
        ))}
      </div>
    </dialog>
  )
}
