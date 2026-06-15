import { Button, Card, Icon, cn } from '@nomik/ui'
import { Lock, ShieldCheck, Map as MapIcon, Trash2, Link2, Check, CircleCheck } from 'lucide-react'

// Context Genesis (B2 · G1) — the one hard ask, staged + plain-language (D7). It connects the owner's
// REAL Gmail (headers only to start; owner-private, never shared) and lets them pick how far back to
// read. The four promises (headers-only · read-only · map-not-copy · delete-anytime) reuse the
// connector OAuth the platform already has.

export type SweepWindow = '90d' | '1y' | 'all'

const PROMISES = [
  { icon: Lock, text: 'Headers only to begin', sub: "who · when · subjects — never the contents. I'll ask again before reading any message in full." },
  { icon: ShieldCheck, text: 'Read-only', sub: "I can't send, move, or delete anything." },
  { icon: MapIcon, text: 'A map, not a copy', sub: 'I store who · what · how-much — never your inbox itself.' },
  { icon: Trash2, text: 'Delete any of it, or all of it', sub: 'one tap revokes access and erases everything derived.' },
]
const WINDOWS: { id: SweepWindow; label: string; sub: string }[] = [
  { id: '90d', label: 'Last 90 days', sub: 'fastest — the live picture' },
  { id: '1y', label: 'Last year', sub: 'most relationships' },
  { id: 'all', label: 'All time', sub: 'the full history' },
]

interface ConsentCardProps {
  connected: boolean
  account?: string | null
  checking?: boolean
  connecting?: boolean
  error?: string | null
  window: SweepWindow
  onWindow: (w: SweepWindow) => void
  onStart: () => void
}

export function ConsentCard({ connected, account, checking, connecting, error, window, onWindow, onStart }: ConsentCardProps) {
  return (
    <Card className="mx-auto w-full max-w-2xl p-6 sm:p-8">
      <p className="font-mono text-[var(--text-size-label-xs)] uppercase tracking-wide text-brand-ink">
        Step 1 · the only consent that matters
      </p>
      <h1 className="mt-2 text-2xl font-bold text-foreground">Let me get to know your world.</h1>
      <p className="mt-2 max-w-prose text-sm text-muted-foreground">
        I&apos;ll read your Gmail to organize your clients, money, and commitments — <strong className="text-foreground">Business
        and Personal, kept separate</strong>. To start I only read <strong className="text-foreground">headers</strong>: who,
        when, subjects. Not the contents.
      </p>

      <ul className="mt-5 space-y-3 rounded-lg border border-border bg-muted/40 p-4">
        {PROMISES.map((p) => (
          <li key={p.text} className="flex gap-3">
            <Icon icon={p.icon} size="sm" className="mt-0.5 shrink-0 text-brand-ink" aria-hidden="true" />
            <span className="text-sm">
              <strong className="text-foreground">{p.text}</strong>{' '}
              <span className="text-muted-foreground">— {p.sub}</span>
            </span>
          </li>
        ))}
      </ul>

      {/* how far back to read */}
      <fieldset className="mt-5">
        <legend className="text-sm font-semibold text-foreground">How far back should I read?</legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {WINDOWS.map((w) => (
            <button
              key={w.id} type="button" aria-pressed={window === w.id} onClick={() => onWindow(w.id)}
              className={cn('rounded-lg border p-3 text-left transition-colors', window === w.id ? 'border-brand/60 bg-brand/10' : 'border-border hover:bg-muted')}
            >
              <span className="flex items-center justify-between">
                <span className={cn('text-sm font-medium', window === w.id ? 'text-brand-ink' : 'text-foreground')}>{w.label}</span>
                {window === w.id && <Icon icon={Check} size="xs" className="text-brand-ink" aria-hidden="true" />}
              </span>
              <span className="mt-0.5 block text-[var(--text-size-label-xs)] text-muted-foreground">{w.sub}</span>
            </button>
          ))}
        </div>
      </fieldset>

      {connected && (
        <p className="mt-4 flex items-center gap-1.5 text-sm text-success">
          <Icon icon={CircleCheck} size="sm" aria-hidden="true" /> Gmail connected{account ? ` · ${account}` : ''}
        </p>
      )}
      {error && <p className="mt-3 text-sm text-destructive">{error}</p>}

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button onClick={onStart} disabled={connecting || checking} aria-label={connected ? 'Read my Gmail' : 'Connect Gmail, headers only'}>
          <Icon icon={Link2} size="sm" className="mr-2" aria-hidden="true" />
          {checking ? 'Checking…' : connecting ? 'Connecting Gmail…' : connected ? 'Read my Gmail →' : 'Connect Gmail (headers only)'}
        </Button>
        <span className="font-mono text-[var(--text-size-code-xs)] text-muted-foreground">
          gmail.metadata — a scope that physically cannot read bodies
        </span>
      </div>
    </Card>
  )
}
