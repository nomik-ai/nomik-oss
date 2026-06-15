// Context Genesis (P3) — the persistent "Needs you" surface: the threads the frontier tier comprehended,
// rendered as rich, owner-oriented, CITED cards. Reads the durable /needs-you/snapshot the sweep persisted
// (live-refreshed). Each card shows WHO IS WHO (participants with roles + sides), the matter + a fresh
// summary, money the right direction, deadlines, whose move — and every fact traceable to its source
// message. Replaces the old structural-only row: a blob you can't read is homework, not context.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { Clock, Users, Banknote, CalendarClock, ArrowRight, ArrowLeft, Search, Link2, HelpCircle, PenLine, Lock, UserCheck, ExternalLink, type LucideIcon } from 'lucide-react'
import { Badge, Button, Card, CardContent, EmptyState, Icon, Skeleton, StateBanner, TooltipHint, cn } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { useFormatters, type Formatters } from '@/shared/intl'
import { contextGenesisApi } from '../api/contextGenesisApi'
import type { ComprehendedThread, Participant, RelationshipPicture, ThreadComprehension } from '../lib/types'

/** Each open-money figure carries its OWN stored currency — localize the number, never convert the value. */
const money = (fmt: Formatters, currency: string, amount: number): string =>
  fmt.number(amount, { style: 'currency', currency })

/** A DATA-derived one-line relationship label (facts + the latest model summary — never a template). */
function relationshipLine(p: RelationshipPicture, fmt: Formatters): string {
  const parts = [`${p.threadCount} threads`]
  for (const m of p.openMoney) parts.push(`${money(fmt, m.currency, m.amount)} ${m.direction === 'owed_to_you' ? 'owed to you' : 'you owe'}`)
  if (p.deadlines.length) parts.push(`${p.deadlines.length} deadline${p.deadlines.length === 1 ? '' : 's'}`)
  return parts.join(' · ')
}

const SIDE: Record<Participant['side'], { label: string; cls: string }> = {
  you: { label: 'you', cls: 'text-primary' },
  counterparty: { label: 'counterpart', cls: 'text-signature' },
  third_party: { label: 'also involved', cls: 'text-muted-foreground' },
}

function moneyLabel(m: NonNullable<ThreadComprehension['money']>, fmt: Formatters): string {
  const dir = m.direction === 'owed_to_you' ? 'owed to you' : 'you owe'
  return `${money(fmt, m.currency, m.amount)} · ${dir}${m.what ? ` · ${m.what}` : ''}`
}

export function ComprehendedThreads({ wsId }: { wsId: string }) {
  const fmt = useFormatters()
  const q = useQuery({
    queryKey: ['ctx-genesis', 'needs-you-snapshot', wsId],
    queryFn: ({ signal }) => contextGenesisApi.needsYouSnapshot(wsId, signal),
    enabled: !!wsId,
    refetchInterval: 30_000, // live: the daily sweep refreshes the cache; pick it up without a reload
  })
  const qc = useQueryClient()
  const markHousehold = useMutation({
    mutationFn: (email: string) => contextGenesisApi.addHousehold(wsId, email),
    onSuccess: () => { toast.success('Marked as your household', { description: 'Applied on the next read — they\'ll no longer be treated as the counterpart.' }); void qc.invalidateQueries({ queryKey: ['ctx-genesis', 'needs-you-snapshot', wsId] }) },
    onError: (e) => toast.error('Could not update household', { description: extractApiErrorMessage(e) }),
  })

  const snap = q.data
  const items = (snap?.needsYou ?? []).filter((t) => t.ballInCourt === 'you')
  const comprehended = snap?.comprehended ?? 0
  const relationships = snap?.relationships ?? []

  return (
    <section>
      <div className="mb-3 flex items-center gap-2">
        <Icon icon={Clock} size="sm" className="text-brand-ink" aria-hidden="true" />
        <h2 className="text-label-xs font-semibold uppercase tracking-wider text-foreground">Needs you</h2>
        {comprehended > 0 && (
          <Badge variant="outline" className="text-label-xs">{comprehended} read closely</Badge>
        )}
      </div>

      {q.isError ? (
        <StateBanner tone="error" title="Couldn't load what needs you" body={extractApiErrorMessage(q.error)}
          action={{ label: 'Retry', onClick: () => { void q.refetch() } }} />
      ) : q.isLoading ? (
        <div className="grid gap-3 lg:grid-cols-2" aria-busy="true">{[0, 1].map((i) => <Skeleton key={i} className="h-44 rounded-lg" />)}</div>
      ) : items.length === 0 ? (
        <EmptyState icon={Clock} title="Nothing waiting on you" description="When a conversation needs your move, it surfaces here — read closely, with who-is-who and what's at stake." />
      ) : (
        <>
          {/* H — the cross-thread picture: people whose threads assemble into one ongoing relationship. */}
          {relationships.length > 0 && (
            <div className="mb-3 rounded-lg border border-border bg-muted/30 p-3">
              <p className="mb-1.5 flex items-center gap-1 text-label-xs uppercase tracking-wide text-muted-foreground">
                <Icon icon={Link2} size="xs" aria-hidden="true" /> ongoing relationships
              </p>
              <ul className="space-y-1">
                {relationships.map((r) => (
                  <li key={r.counterpartEmail} className="text-sm">
                    <span className="font-medium text-foreground">{r.counterpartName}</span>
                    {r.role && <span className="text-muted-foreground"> · {r.role}</span>}
                    <span className="ml-1 font-mono text-code-xs text-muted-foreground">— {relationshipLine(r, fmt)}</span>
                    {r.synthesis && <p className="mt-0.5 text-sm leading-snug text-muted-foreground">{r.synthesis}</p>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          <div className="grid gap-3 lg:grid-cols-2">
            {items.map((t) => <ThreadCard key={t.threadId} item={t} onMarkHousehold={(e) => markHousehold.mutate(e)} marking={markHousehold.isPending} />)}
          </div>
        </>
      )}
    </section>
  )
}

function ThreadCard({ item, onMarkHousehold, marking }: { item: ComprehendedThread; onMarkHousehold: (email: string) => void; marking: boolean }) {
  const fmt = useFormatters()
  const c = item.comprehension
  // Structural-only (not yet comprehended) — an honest minimal row, never a fake summary.
  if (!c) {
    return (
      <Card><CardContent className="p-3.5">
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-semibold">{item.subject || '(no subject)'}</span>
          <Badge variant="outline" className="shrink-0 text-label-xs">{item.idleDays}d</Badge>
        </div>
        <p className="mt-1 font-mono text-code-xs text-muted-foreground">{item.counterpartName} · waiting on you</p>
      </CardContent></Card>
    )
  }

  const counterpart = c.counterpart ?? { name: item.counterpartName, role: '' }
  const move: { label: string; variant: 'warning' | 'success' | 'outline'; icon: LucideIcon } =
    c.whoseMove === 'you' ? { label: 'your move', variant: 'warning', icon: ArrowLeft }
      : c.whoseMove === 'them' ? { label: 'their move', variant: 'outline', icon: ArrowRight }
        : { label: 'no move', variant: 'outline', icon: ArrowRight }

  return (
    <Card className="border-t-2 border-t-signature">
      <CardContent className="space-y-3 p-3.5">
        {/* headline + the principal OTHER party (oriented around you) */}
        <div>
          <div className="flex items-start gap-2">
            <span className="min-w-0 flex-1 text-sm font-semibold text-foreground">{c.headline || item.subject}</span>
            {c.confidence.overall < 0.5 && (
              <TooltipHint label="Low confidence — treat as a guess">
                <Badge variant="outline" aria-label="Low confidence — treat as a guess" className="shrink-0 text-label-xs text-muted-foreground">~ unsure</Badge>
              </TooltipHint>
            )}
            <Badge variant={move.variant} className="shrink-0 text-label-xs"><Icon icon={move.icon} size="xs" className="mr-0.5" />{move.label}</Badge>
          </div>
          <p className="mt-0.5 font-mono text-code-xs text-muted-foreground">
            {counterpart.name}{counterpart.role ? ` · ${counterpart.role}` : ''} · {item.idleDays}d idle
          </p>
        </div>

        {/* the fresh, specific sentence — never a template */}
        <p className="text-sm leading-snug text-foreground">{c.summary}</p>

        {/* money (the right direction) + deadlines */}
        {(c.money || c.deadlines.length > 0) && (
          <div className="flex flex-wrap gap-1.5">
            {c.money && (
              <Badge variant={c.money.direction === 'owed_to_you' ? 'success' : 'warning'} className="text-label-xs">
                <Icon icon={Banknote} size="xs" className="mr-1" />{moneyLabel(c.money, fmt)}
              </Badge>
            )}
            {c.deadlines.map((d, i) => (
              <Badge key={i} variant="outline" className="text-label-xs"><Icon icon={CalendarClock} size="xs" className="mr-1" />{d.date}{d.what ? ` · ${d.what}` : ''}</Badge>
            ))}
          </div>
        )}

        {/* who is who — the participant list with roles + sides, oriented around the owner */}
        {c.participants.length > 0 && (
          <div>
            <p className="mb-1 flex items-center gap-1 text-label-xs uppercase tracking-wide text-muted-foreground">
              <Icon icon={Users} size="xs" aria-hidden="true" /> who is who
            </p>
            <ul className="space-y-0.5">
              {c.participants.map((p, i) => (
                <li key={i} className="flex items-baseline gap-2 text-sm">
                  <span className="font-medium text-foreground">{p.name}</span>
                  <span className="text-muted-foreground">— {p.role}</span>
                  {/* owner correction: bless a mis-sided person as own-side (never the counterpart again) */}
                  {p.side !== 'you' && p.email && (
                    <Button size="xs" variant="ghost" className="ml-auto h-auto px-1 py-0 text-label-xs text-muted-foreground" disabled={marking}
                      title={`Mark ${p.name} as your household`} onClick={() => onMarkHousehold(p.email as string)}>
                      <Icon icon={UserCheck} size="xs" className="mr-0.5" aria-hidden="true" /> this is me
                    </Button>
                  )}
                  <span className={cn(p.side !== 'you' && p.email ? '' : 'ml-auto', 'font-mono text-code-xs', SIDE[p.side].cls)}>{SIDE[p.side].label}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* open questions hanging over the matter */}
        {c.openQuestions.length > 0 && (
          <ul className="space-y-0.5">
            {c.openQuestions.map((q, i) => (
              <li key={i} className="flex items-start gap-1.5 text-sm text-muted-foreground">
                <Icon icon={HelpCircle} size="xs" className="mt-0.5 shrink-0" aria-hidden="true" />{q}
              </li>
            ))}
          </ul>
        )}

        {/* the draft-ready next move — gated (nothing sends without approval) */}
        {c.suggestedNextAction.kind !== 'none' && (
          <div className="rounded-md border border-brand/30 bg-brand/5 p-2.5">
            <p className="flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wide text-brand-ink">
              <Icon icon={PenLine} size="xs" aria-hidden="true" /> suggested next move · {c.suggestedNextAction.kind}
            </p>
            {c.suggestedNextAction.draft && (
              <p className="mt-1.5 whitespace-pre-wrap rounded border border-border bg-card p-2 text-sm text-foreground">{c.suggestedNextAction.draft}</p>
            )}
            <p className="mt-1.5 flex items-center gap-1 text-label-xs text-muted-foreground">
              <Icon icon={Lock} size="xs" aria-hidden="true" /> Nothing sends until you approve it.
            </p>
          </div>
        )}

        {/* show your work — every fact traceable to its source, the thread one click away in Gmail */}
        {(c.evidence.length > 0 || item.sourceMessageId) && (
          <details className="group">
            <summary className="flex cursor-pointer items-center gap-1 text-label-xs text-muted-foreground hover:text-foreground">
              <Icon icon={Search} size="xs" aria-hidden="true" /> How do I know this?{c.evidence.length ? ` (${c.evidence.length})` : ''}
            </summary>
            <ul className="mt-1.5 space-y-1 border-l-2 border-border pl-3">
              {c.evidence.map((e, i) => (
                <li key={i} className="text-label-xs text-muted-foreground">
                  <span className="text-foreground">{e.fact}</span>
                  <span className="ml-1 font-mono">— {e.fromMessage}</span>
                </li>
              ))}
            </ul>
            {item.sourceMessageId && (
              <a
                className="mt-1.5 inline-flex items-center gap-1 pl-3 text-label-xs text-brand-ink hover:underline"
                href={`https://mail.google.com/mail/u/0/#search/rfc822msgid:${encodeURIComponent(item.sourceMessageId.replace(/[<>]/g, ''))}`}
                target="_blank" rel="noopener noreferrer"
              >
                <Icon icon={ExternalLink} size="xs" aria-hidden="true" /> Open the source in Gmail
              </a>
            )}
          </details>
        )}
      </CardContent>
    </Card>
  )
}
