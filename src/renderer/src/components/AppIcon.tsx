const ICON = new URL('../../../../build/icon.png', import.meta.url).href

/** The app icon, scaled so its visible 824px tile fills the box without the macOS icon margins. */
export function AppIcon({ size }: { size: number }): React.JSX.Element {
  return <img src={ICON} alt="" width={size} height={size} draggable={false} className="shrink-0" style={{ transform: 'scale(1.24)' }} />
}
