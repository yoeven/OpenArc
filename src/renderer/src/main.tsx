import { createRoot } from 'react-dom/client'
import './styles.css'
import { bootstrap } from './lib/store'

const params = new URLSearchParams(location.search)
const isPage = location.protocol === 'openarc:' && location.hostname !== 'ui'
const view = isPage ? 'page' : params.get('view') ?? 'shell'

document.documentElement.dataset.view = view
// The picture-in-picture pop-out only draws playback controls; it doesn't follow the app state.
if (view !== 'pip') bootstrap()

/**
 * Each view's code is its own chunk, loaded before the first render. With lazy() the root first committed an empty
 * Suspense fallback, and React holds content back about 300 ms after showing a fallback, on every window, HUD and page.
 */
async function load(): Promise<React.JSX.Element> {
  switch (view) {
    case 'overlay': {
      const { default: OverlayApp } = await import('./overlay/OverlayApp')
      return <OverlayApp />
    }
    case 'hud': {
      const { default: HudApp } = await import('./hud/HudApp')
      return <HudApp name={params.get('hud') ?? 'status'} />
    }
    case 'pip': {
      const { default: PipApp } = await import('./pip/PipApp')
      return <PipApp kind={params.get('kind') ?? 'video'} host={params.get('host') ?? ''} />
    }
    case 'little': {
      const { default: LittleApp } = await import('./shell/LittleApp')
      return <LittleApp />
    }
    case 'page': {
      const { default: PagesApp } = await import('./pages/PagesApp')
      return <PagesApp page={location.hostname} subpage={location.pathname.replace(/^\//, '')} />
    }
    default: {
      const { default: ShellApp } = await import('./shell/ShellApp')
      return <ShellApp />
    }
  }
}

// An uncaught React error unmounts the controls without crashing Chromium.
const controls = view === 'shell' || view === 'little' || view === 'overlay'
function failed(error: unknown): void {
  if (controls) window.openarc.reportControlFailure()
  window.reportError(error)
}

load().then(app => createRoot(document.getElementById('root')!, controls ? { onUncaughtError: failed } : undefined).render(app)).catch(failed)
