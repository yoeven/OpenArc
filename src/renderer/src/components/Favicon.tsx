import { useState } from 'react'
import { Archive, Clock, Download, Globe, History, List, Puzzle, Settings, Library } from 'lucide-react'

const INTERNAL_ICONS: Record<string, typeof Globe> = {
  history: History,
  library: Library,
  downloads: Download,
  archive: Archive,
  settings: Settings,
  'browser-settings': Settings,
  'chrome-urls': List,
  extensions: Puzzle,
  recent: Clock
}

function internalIcon(name: string): typeof Globe | undefined {
  return Object.hasOwn(INTERNAL_ICONS, name) ? INTERNAL_ICONS[name] : undefined
}

export function Favicon({ src, url, size = 16, className = '' }: { src?: string | null; url?: string; size?: number; className?: string }): React.JSX.Element {
  const [failed, setFailed] = useState<string | null>(null)
  if (url?.startsWith('openarc://')) {
    const page = url.replace('openarc://', '').split(/[/?#]/)[0]
    const sub = page === 'browser-settings' ? undefined : url.replace('openarc://', '').split('/')[1]
    const Icon = internalIcon(sub ?? '') ?? internalIcon(page) ?? Globe
    return <Icon size={size} strokeWidth={1.8} className={`shrink-0 oa-dim ${className}`} />
  }
  if (!src || failed === src) {
    if (!url || url === 'about:blank') return <Globe size={size} strokeWidth={1.6} className={`shrink-0 oa-faint ${className}`} />
    // Arc shows a clean translucent rounded square when a tab has no favicon yet (no letter monogram).
    const box = size >= 14 ? size - 2 : size
    return (
      <span
        className={`inline-block shrink-0 rounded-[4px] ${className}`}
        style={{ width: box, height: box, background: 'color-mix(in srgb, var(--oa-text) 28%, transparent)' }}
      />
    )
  }
  return (
    <img
      src={src}
      width={size}
      height={size}
      draggable={false}
      onError={() => setFailed(src)}
      className={`shrink-0 rounded-[4px] object-contain ${className}`}
      style={{ width: size, height: size }}
    />
  )
}
