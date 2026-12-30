import { MAPPED_CHROME_PAGES, NATIVE_CHROME_PAGES } from '@shared/urls'
import { invoke } from '../lib/api'
import { PageHeader } from './PagesApp'

/** Web pages can't navigate to chrome:// themselves, so links go through the main process. */
function open(e: React.MouseEvent, url: string): void {
  e.preventDefault()
  if (e.metaKey || e.ctrlKey) invoke('tab.new', { url, background: true, notify: true })
  else invoke('tab.navigate', { input: url })
}

function UrlList({ title, items }: { title: string; items: { url: string; note?: string }[] }): React.JSX.Element {
  return (
    <section className="mb-6">
      <h2 className="mb-2 px-2 text-[12px] font-semibold uppercase tracking-wide oa-faint">{title}</h2>
      <div className="overflow-hidden rounded-[12px]" style={{ background: 'var(--oa-overlay-bg)', border: '1px solid var(--oa-divider)' }}>
        {items.map(({ url, note }) => (
          <a
            key={url}
            href={url}
            onClick={(e) => open(e, url)}
            className="flex h-11 items-center gap-3 px-3 hover:bg-[var(--oa-hover)]"
            style={{ borderBottom: '1px solid var(--oa-divider)' }}
          >
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" style={{ color: 'var(--oa-accent)' }}>
              {url}
            </span>
            {note && <span className="shrink-0 text-[12px] oa-faint">{note}</span>}
          </a>
        ))}
      </div>
    </section>
  )
}

export function ChromeUrlsPage(): React.JSX.Element {
  const from = new URLSearchParams(location.search).get('from')
  return (
    <div className="pb-16">
      <PageHeader title="Chrome URLs" />
      <div className="mx-auto max-w-[860px] px-8">
        {from && (
          <div className="mb-6 rounded-[12px] px-4 py-3 text-[13px] leading-[18px]" style={{ background: 'var(--oa-pill)' }}>
            <span className="font-mono font-medium">{from}</span> isn’t available in OpenArc. Here are the chrome:// pages that are.
          </div>
        )}
        <UrlList title="OpenArc pages" items={Object.entries(MAPPED_CHROME_PAGES).map(([host, target]) => ({ url: `chrome://${host}`, note: target === 'about:blank' ? 'New tab' : target }))} />
        <UrlList title="Chromium pages" items={NATIVE_CHROME_PAGES.map((host) => ({ url: `chrome://${host}` }))} />
      </div>
    </div>
  )
}
