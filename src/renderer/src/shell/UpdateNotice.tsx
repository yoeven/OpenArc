import { ArrowRight, Heart, X } from 'lucide-react'
import { AnimatePresence, motion } from 'motion/react'
import { HOMEPAGE } from '@shared/help'
import { invoke } from '../lib/api'
import { useReducedMotion } from '../lib/reducedMotion'
import { useStore } from '../lib/store'

/** Above the bottom bar: a pill while an update waits for a restart, then a card in the new version. Both follow supplied screenshots of Arc. */
export function UpdateNotice(): React.JSX.Element {
  const ready = useStore((s) => s.app?.updateReady)
  const updated = useStore((s) => s.app?.updatedTo)
  const reduced = useReducedMotion()
  const dismiss = (): void => void invoke('app.dismissUpdated')
  const shown = ready ? 'ready' : updated ? 'updated' : null
  return (
    <AnimatePresence initial={false} mode="wait">
      {shown && (
        <motion.div
          key={shown}
          className="no-drag shrink-0 overflow-hidden"
          initial={reduced ? false : { opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          exit={{ opacity: 0, height: 0, transition: { duration: reduced ? 0 : 0.15 } }}
          transition={{ duration: reduced ? 0 : 0.25, ease: 'easeOut' }}
        >
          {shown === 'ready' ? (
            <div className="px-[10px] pb-[8px] pt-[6px]">
              <button
                title={`Restart to update to OpenArc ${ready}`}
                className="flex h-[32px] w-full items-center justify-center rounded-full px-3 text-[13px] font-medium transition-colors hover:bg-[color-mix(in_srgb,var(--oa-text)_20%,transparent)]"
                style={{ color: 'var(--oa-text)', border: '1px solid color-mix(in srgb, var(--oa-text) 20%, transparent)', backgroundColor: 'color-mix(in srgb, var(--oa-text) 12%, transparent)' }}
                onClick={() => invoke('app.checkForUpdates')}
              >
                <span className="truncate">New OpenArc Version Available</span>
              </button>
            </div>
          ) : (
            <div className="px-[8px] pb-[6px] pt-[6px]">
              <section aria-label="OpenArc updated" className="relative rounded-[10px] px-[12px] pb-[8px] pt-[11px] text-white" style={{ background: 'color-mix(in srgb, var(--oa-base) 18%, #050607)' }}>
                <div className="flex items-start pr-6 text-[13px] font-semibold leading-[18px]">
                  <span className="truncate">OpenArc updated!</span>
                  <svg aria-hidden width="7" height="7" viewBox="0 0 7 7" className="ml-[2px] shrink-0 opacity-70" stroke="currentColor" strokeLinecap="round"><path d="M3.5 1V6M1 3.5H6" /></svg>
                </div>
                <button aria-label="Close" className="absolute right-[7px] top-[8px] flex h-[22px] w-[22px] items-center justify-center rounded-[6px] text-white/50 hover:bg-white/10 hover:text-white" onClick={dismiss}><X size={14} /></button>
                {HOMEPAGE ? (
                  <button
                    className="-mx-[6px] mt-[5px] flex h-[28px] items-center gap-[10px] rounded-[7px] px-[6px] text-[13px] font-medium text-white/65 hover:bg-white/10 hover:text-white"
                    onClick={() => {
                      void invoke('tab.new', { url: `${HOMEPAGE}/releases/tag/v${updated}` })
                      dismiss()
                    }}
                  >
                    <Heart size={14} />
                    <span className="flex items-center gap-1">What’s new <ArrowRight size={13} /></span>
                  </button>
                ) : <div className="mt-[3px] pb-[3px] text-[12px] text-white/65">Version {updated}</div>}
              </section>
            </div>
          )}
        </motion.div>
      )}
    </AnimatePresence>
  )
}
