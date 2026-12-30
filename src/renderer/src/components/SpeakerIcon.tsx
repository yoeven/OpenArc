const BODY = 'M0.65 4.2h3.2l4.2-3.55v11.7L3.85 8.8H0.65z'

/** Arc's audio mark on a tab row (SF Symbols' speaker with three waves, 17.5 x 12.5 pt of ink) and its muted form (speaker with a slash, 15 x 14.5 pt). */
export function SpeakerIcon({ muted = false }: { muted?: boolean }): React.JSX.Element {
  if (muted) {
    return (
      <svg width="15" height="14.5" viewBox="0 0 15 14.5" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
        <mask id="oa-speaker-slash" maskUnits="userSpaceOnUse" x="0" y="0" width="15" height="14.5">
          <rect width="15" height="14.5" fill="#fff" stroke="none" />
          <path d="M0.6 0.6l13.8 13.3" stroke="#000" strokeWidth="3.4" />
        </mask>
        <path d={BODY} transform="translate(2.2 0.75)" mask="url(#oa-speaker-slash)" />
        <path d="M0.6 0.6l13.8 13.3" />
      </svg>
    )
  }
  return (
    <svg width="17.5" height="13" viewBox="0 0 17.5 13" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round">
      <path d={BODY} />
      <path d="M10.75 4.2a3.4 3.4 0 0 1 0 4.6" />
      <path d="M12.65 2.45a6 6 0 0 1 0 8.1" />
      <path d="M14.6 0.85a8.5 8.5 0 0 1 0 11.3" />
    </svg>
  )
}
