import { useState } from 'react'
import { ArrowLeft, CircleHelp, ListFilter, X } from 'lucide-react'
import { Card, IconButton } from './kit'

interface Props {
  title: string
  back: () => void
  filter?: string
  setFilter?: (value: string) => void
  help?: React.ReactNode
  children: React.ReactNode
}

export function CookiePage({ title, back, filter, setFilter, help, children }: Props): React.JSX.Element {
  const [showHelp, setShowHelp] = useState(false)
  return (
    <section data-group className="leading-5">
      <Card>
        <div className="flex min-h-14 flex-wrap items-center gap-[10px] border-b border-[var(--cr-divider)] py-2 pl-[10px] pr-5">
          <IconButton title="Back" onClick={back}><ArrowLeft size={20} /></IconButton>
          <h3 className="mr-auto text-[14px] font-medium">{title}</h3>
          {help && <IconButton title="Help" onClick={() => setShowHelp(value => !value)}><CircleHelp size={18} /></IconButton>}
          {setFilter && <label className="ml-1 flex h-8 w-[180px] max-w-full items-center gap-2 border-b border-[var(--cr-outline)] text-[var(--cr-text2)] focus-within:border-[var(--cr-accent)]">
            <ListFilter size={18} className="shrink-0" />
            <input
              className="min-w-0 flex-1 bg-transparent text-[var(--cr-text)] outline-none placeholder:text-[var(--cr-text2)]"
              placeholder="Filter sites on page"
              aria-label="Filter sites on page"
              value={filter}
              onChange={e => setFilter(e.currentTarget.value)}
              onKeyDown={e => {
                if (e.key === 'Escape' && !e.nativeEvent.isComposing && filter) {
                  e.stopPropagation()
                  setFilter('')
                }
              }}
            />
            {filter && <button aria-label="Clear filter" className="rounded-full p-1 hover:bg-[var(--cr-hover)]" onClick={() => setFilter('')}><X size={16} /></button>}
          </label>}
        </div>
        {showHelp && <div role="note" className="bg-[var(--cr-hover)] px-5 py-4">{help}</div>}
        {children}
      </Card>
    </section>
  )
}
