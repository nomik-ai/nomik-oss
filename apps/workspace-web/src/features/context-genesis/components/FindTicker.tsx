import { Card, Dot, cn } from '@nomik/ui'
import type { TickerFind } from '../lib/types'
import { WORLD_STYLE } from '../lib/worldStyle'

// Context Genesis (B2 · G3) — the ticker IS the progress bar. Not "78%" — actual finds, each a real
// classified sender with its evidence (domain · two-way · financial · sensitive). It connects the dots
// in real time as the sweep streams; aria-live="polite" announces new finds to assistive tech.
export function FindTicker({ finds, reading }: { finds: TickerFind[]; reading: boolean }) {
  return (
    <Card role="region" aria-label="Live finds" className="flex h-full flex-col">
      <header className="flex items-center justify-between border-b border-border px-3 py-2">
        <span className="text-sm font-semibold text-foreground">connecting the dots</span>
        {reading && <span className="font-mono text-[var(--text-size-label-xs)] text-brand-ink">live</span>}
      </header>
      <ol aria-live="polite" aria-busy={reading} className="flex-1 space-y-1.5 overflow-y-auto p-3">
        {finds.length === 0 && (
          <li className="text-sm text-muted-foreground">{reading ? 'reading senders…' : 'no finds yet'}</li>
        )}
        {finds.map((f) => {
          const w = WORLD_STYLE[f.world]
          return (
            <li key={f.id} className="flex items-start gap-2 text-sm">
              <Dot aria-hidden="true" className={cn('mt-1.5', w.dot)} />
              <span className="min-w-0">
                <span className="font-medium text-foreground">{f.name}</span>
                <span className="text-muted-foreground"> · {f.detail}</span>
              </span>
            </li>
          )
        })}
      </ol>
    </Card>
  )
}
