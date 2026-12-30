import { useState } from 'react'
import { ConsentDialog } from './ConsentDialog'
import { Check, CornerDownLeft, MoveHorizontal } from 'lucide-react'
import type { OverlayState } from '@shared/types'
import { invoke } from '../lib/api'
import { useStore } from '../lib/store'
import { eases } from '../shell/motion'

function ProfileAvatar(): React.JSX.Element {
  return (
    <div className="relative h-[61px] w-[61px]">
      <div className="absolute inset-0 rounded-full" style={{ border: '1px dashed color-mix(in srgb, var(--oa-text) 22%, transparent)' }} />
      <svg className="absolute left-[4px] top-[4px]" width={53} height={53} viewBox="0 0 53 53" aria-hidden>
        <circle cx={26.5} cy={26.5} r={25.5} fill="#4a4790" stroke="#7470cc" strokeWidth={2} />
        <rect x={15.75} y={8} width={6.5} height={15} rx={3.25} fill="#cac8f4" />
        <rect x={30.75} y={8} width={6.5} height={15} rx={3.25} fill="#cac8f4" />
        <path d="M12.5 31 Q26.5 45 40.5 31" fill="none" stroke="#cac8f4" strokeWidth={4.6} strokeLinecap="round" />
      </svg>
      <span className="absolute bottom-[-1px] right-[-1px] flex h-[19px] w-[19px] items-center justify-center rounded-full" style={{ background: '#d8d7ef', color: '#4a4790', boxShadow: '0 0 0 2px var(--oa-overlay-bg)' }}>
        <MoveHorizontal size={11} strokeWidth={2.8} />
      </span>
    </div>
  )
}

function KeyHint({ children, primary }: { children: React.ReactNode; primary?: boolean }): React.JSX.Element {
  return (
    <span
      className="ml-[10px] flex h-[20px] min-w-[29px] items-center justify-center rounded-[6px] px-[6px] text-[11px] font-bold tracking-[0.02em]"
      style={primary ? { background: 'rgba(255,255,255,0.16)', boxShadow: 'inset 0 0 0 1.5px rgba(255,255,255,0.45)' } : { background: 'light-dark(rgba(0,0,0,0.08), rgba(255,255,255,0.14))', color: 'color-mix(in srgb, var(--oa-text) 75%, transparent)' }}
    >
      {children}
    </span>
  )
}

/** Arc's sheet before tabs move into a Space on another Profile. */
export function MoveTabDialog({ state }: { state: OverlayState }): React.JSX.Element {
  const space = useStore((s) => s.app?.spaces.find((sp) => sp.id === state.spaceId))
  const [dontAsk, setDontAsk] = useState(false)
  const name = space?.name || 'this Space'
  const many = (state.count ?? 1) > 1
  const answer = (ok: boolean): void => {
    if (state.moveRequestId) void invoke('tab.answerMove', { requestId: state.moveRequestId, ok, dontAsk: ok && dontAsk })
  }

  return (
    <div className="absolute inset-0 flex items-center justify-center">
      <ConsentDialog
        role="alertdialog"
        aria-labelledby="move-heading"
        aria-describedby="move-warning move-undo"
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1, transition: eases.popover }}
        exit={{ opacity: 0, scale: 0.98, transition: eases.commandClose }}
        className="max-h-[calc(100vh-16px)] w-[453px] overflow-y-auto rounded-[14px] pb-[27px] pl-[37px] pr-[27px] pt-[37px] [overflow-wrap:anywhere]"
        style={{ background: 'color-mix(in srgb, var(--oa-accent) 9%, var(--oa-overlay-bg))', boxShadow: '0 0 0 1px var(--oa-overlay-border), 0 24px 70px rgba(0,0,0,0.45)', color: 'var(--oa-text)' }}
      >
        <ProfileAvatar />
        <h2 id="move-heading" className="mt-[18px] text-[18px] font-semibold leading-[24px]">
          Move {many ? `${state.count} tabs` : 'tab'} to <span className="font-bold">{name}</span>?
        </h2>
        <p id="move-warning" className="mt-[14px] pr-[10px] text-[14px] leading-[18px]" style={{ color: 'var(--oa-text-dim)' }}>
          <span className="font-bold">{name}</span> uses a different profile. {many ? 'These tabs will reopen' : 'This tab will reopen'} there, and you may need to sign in again.
        </p>
        <p id="move-undo" className="mt-[18px] text-[14px] leading-[18px]" style={{ color: 'var(--oa-text-dim)' }}>
          Save your work first. Undo can’t restore unsaved changes.
        </p>
        <div className="mt-[37px] flex items-center">
          <label className="flex flex-1 cursor-default select-none items-center gap-[6px] text-[15px]" style={{ color: 'var(--oa-text-dim)' }}>
            <input type="checkbox" className="peer sr-only" checked={dontAsk} onChange={(e) => setDontAsk(e.target.checked)} />
            <span
              className="flex h-[15px] w-[15px] items-center justify-center rounded-[4px] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2"
              style={dontAsk ? { background: 'var(--oa-accent)', color: 'var(--oa-accent-text)' } : { background: 'light-dark(rgba(0,0,0,0.06), rgba(255,255,255,0.14))', boxShadow: 'inset 0 0 0 1px light-dark(rgba(0,0,0,0.3), rgba(255,255,255,0.08))' }}
            >
              {dontAsk && <Check size={11} strokeWidth={3} />}
            </span>
            Don’t ask again
          </label>
          <button
            className="flex h-[36px] items-center rounded-[9px] pl-[12px] pr-[8px] text-[15px] font-medium transition-[filter] hover:brightness-110"
            style={{ background: 'color-mix(in srgb, var(--oa-accent) 22%, var(--oa-overlay-bg))', boxShadow: 'inset 0 0 0 1.5px color-mix(in srgb, var(--oa-accent) 55%, transparent)', color: 'var(--oa-text)' }}
            onClick={() => answer(false)}
          >
            Cancel
            <KeyHint>ESC</KeyHint>
          </button>
          <button
            autoFocus
            className="ml-[8px] flex h-[36px] items-center rounded-[9px] pl-[13px] pr-[8px] text-[15px] font-medium transition-[filter] hover:brightness-110"
            style={{ background: 'var(--oa-accent)', color: 'var(--oa-accent-text)', boxShadow: 'inset 0 -2px 0 rgba(0,0,0,0.18)' }}
            onClick={() => answer(true)}
          >
            Move it
            <KeyHint primary>
              <CornerDownLeft size={12} strokeWidth={2.4} />
            </KeyHint>
          </button>
        </div>
      </ConsentDialog>
    </div>
  )
}
