import { Card, cn } from '@nomik/ui'

// Context Genesis (B2 · G2) — the collapse that makes 15 years feel instant. One verdict per sender
// covers thousands of emails: 91k messages → ~2k senders → ~180 that matter. Honest from the first
// second — "last 90 days · widening ⟳" always says when a number can still grow (§5.4). Never a
// fake-complete spinner.

interface KickoffShapeProps {
  messages: number | null
  threads: number | null
  totalSenders: number
  sendersRead: number
  window: string
  widening?: string | null
  reading: boolean
}

const fmt = (n: number): string => n.toLocaleString()

export function KickoffShape({ messages, threads, totalSenders, sendersRead, window, widening, reading }: KickoffShapeProps) {
  const pct = totalSenders > 0 ? Math.min(100, Math.round((sendersRead / totalSenders) * 100)) : reading ? 8 : 0
  return (
    <section aria-label="Mailbox shape" className="grid gap-3 sm:grid-cols-3">
      <Tile label="size" value={messages != null ? fmt(messages) : '—'} sub={threads != null ? `${fmt(threads)} threads` : 'reading…'} />
      <Tile label="collapses to" value={totalSenders > 0 ? `~${fmt(totalSenders)}` : '—'} sub="unique senders → the ones that matter" />
      <Tile label="reading now" value={fmt(sendersRead)} sub={`one verdict per sender · ${window}`} />
      <div className="sm:col-span-3">
        <div className="flex items-center justify-between text-[var(--text-size-label-xs)] text-muted-foreground">
          <span>{window === 'all' ? 'all time' : `last ${window}`}</span>
          {reading && <span className="font-mono">{widening ? `widening ⟳ ${widening}` : 'reading…'}</span>}
        </div>
        <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Scan progress">
          <div className={cn('h-full rounded-full bg-brand transition-[width] duration-500', reading && 'motion-safe:animate-pulse')} style={{ width: `${Math.max(pct, reading ? 6 : pct)}%` }} />
        </div>
      </div>
    </section>
  )
}

function Tile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <Card padding="compact">
      <p className="text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-1 text-xl font-bold tabular-nums text-foreground">{value}</p>
      <p className="mt-0.5 font-mono text-[var(--text-size-code-xs)] text-muted-foreground">{sub}</p>
    </Card>
  )
}
