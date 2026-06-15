import { Button, Card, Icon } from '@nomik/ui'
import { Clock, Send, CheckCircle2, ShieldAlert, Bot, ArrowRight } from 'lucide-react'
import type { NeedsYouList, OverdueInvoice, ChaseResult, ThreadIntent } from '../lib/types'

// Context Genesis (B3 · G7) — what needs you, ranked across both worlds, and the ONE gated win that
// earns the workspace. Human reach-ins (needsYou) rank above automated/transactional noise (admin) —
// the F5 isHuman floor, surfaced. The one win drafts a reminder for the oldest overdue invoice and
// routes it through the fail-closed gate: ONE human approval before anything sends. Presentational —
// the page supplies the data + the chase handler (so /__preview renders it offline).

interface NeedsYouPanelProps {
  list: NeedsYouList
  oneWin?: OverdueInvoice | null
  chase?: ChaseResult | null
  chasing?: boolean
  onChase?: (invoice: OverdueInvoice) => void
  onContinue: () => void
  loading?: boolean
}

export function NeedsYouPanel({ list, oneWin, chase, chasing, onChase, onContinue, loading }: NeedsYouPanelProps) {
  const empty = !loading && list.needsYou.length === 0 && list.admin.length === 0 && !oneWin
  return (
    <Card className="mx-auto w-full max-w-2xl p-6">
      <div className="flex items-center gap-2">
        <Icon icon={Clock} size="sm" className="text-brand-ink" aria-hidden="true" />
        <h1 className="text-xl font-bold text-foreground">What needs you</h1>
      </div>
      <p className="mt-1 text-sm text-muted-foreground">Ranked across both worlds — people who are waiting on you come first.</p>

      {empty ? (
        <Card className="mt-4 p-8 text-center">
          <p className="text-sm text-foreground">Nothing waiting on you right now.</p>
          <p className="mt-1 text-sm text-muted-foreground">As your worlds are built, the threads where someone&apos;s waiting on you surface here.</p>
        </Card>
      ) : (
        <>
          {list.needsYou.length > 0 && (
            <ul className="mt-4 divide-y divide-border rounded-lg border border-border">
              {list.needsYou.map((t) => <IntentRow key={t.threadId} intent={t} />)}
            </ul>
          )}
          {list.admin.length > 0 && (
            <div className="mt-3">
              <p className="mb-1 flex items-center gap-1.5 text-[var(--text-size-label-xs)] uppercase tracking-wide text-muted-foreground">
                <Icon icon={Bot} size="xs" aria-hidden="true" /> automated · lower priority
              </p>
              <ul className="divide-y divide-border rounded-lg border border-border opacity-75">
                {list.admin.map((t) => <IntentRow key={t.threadId} intent={t} />)}
              </ul>
            </div>
          )}
        </>
      )}

      {oneWin && <OneWinCard invoice={oneWin} chase={chase} chasing={chasing} onChase={onChase} />}

      <div className="mt-6 flex justify-end">
        <Button onClick={onContinue}>Continue <Icon icon={ArrowRight} size="sm" className="ml-1" aria-hidden="true" /></Button>
      </div>
    </Card>
  )
}

function IntentRow({ intent }: { intent: ThreadIntent }) {
  return (
    <li className="flex items-center gap-3 px-3 py-2">
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-foreground">{intent.subject || '(no subject)'}</span>
        <span className="block truncate text-[var(--text-size-label-xs)] text-muted-foreground">{intent.counterpartName}</span>
      </span>
      <span className="shrink-0 text-[var(--text-size-label-xs)] text-muted-foreground">
        {intent.ballInCourt === 'you' ? 'waiting on you' : 'waiting on them'} · {intent.idleDays}d
      </span>
    </li>
  )
}

function OneWinCard({ invoice, chase, chasing, onChase }: { invoice: OverdueInvoice; chase?: ChaseResult | null; chasing?: boolean; onChase?: (i: OverdueInvoice) => void }) {
  if (chase?.status === 'approval-pending') {
    return (
      <div className="mt-4 rounded-lg border border-[color:var(--positive-border)] bg-success-tint p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-success">
          <Icon icon={CheckCircle2} size="sm" aria-hidden="true" /> Reminder drafted — one approval to send
        </p>
        <p className="mt-1 text-sm text-muted-foreground">{chase.summary}</p>
        <Card className="mt-2 p-2 text-[var(--text-size-code-xs)] text-muted-foreground">
          To: {chase.preview.to} · {chase.preview.subject}
        </Card>
        <p className="mt-2 text-[var(--text-size-label-xs)] text-muted-foreground">Nothing sends until you approve it. Find it under Approvals.</p>
      </div>
    )
  }
  if (chase?.status === 'blocked') {
    return (
      <div className="mt-4 rounded-lg border border-[color:var(--warning-border)] bg-warning-tint p-4">
        <p className="flex items-center gap-2 text-sm font-semibold text-warning">
          <Icon icon={ShieldAlert} size="sm" aria-hidden="true" /> Held back — not sent
        </p>
        <p className="mt-1 text-sm text-muted-foreground">{chase.reason}</p>
      </div>
    )
  }
  return (
    <div className="mt-4 rounded-lg border border-brand/40 bg-brand/5 p-4">
      <p className="text-sm font-semibold text-foreground">▶ The one win — {invoice.counterpartName} is {invoice.amount} overdue ({invoice.daysOverdue} days).</p>
      <p className="mt-1 text-sm text-muted-foreground">
        I drafted a warm reminder in your voice{invoice.invoiceRef ? `, citing invoice ${invoice.invoiceRef}` : ''}. <strong className="text-foreground">One human approval</strong> before anything sends.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button disabled={chasing} onClick={() => onChase?.(invoice)}>
          <Icon icon={Send} size="sm" className="mr-1.5" aria-hidden="true" />{chasing ? 'Drafting…' : 'Review & send'}
        </Button>
      </div>
    </div>
  )
}
