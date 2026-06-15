import { useState, type FormEvent } from 'react'
import { Link, useParams } from 'react-router'
import { toast } from 'sonner'
import { Target, Plus, DollarSign, Lightbulb, ListChecks, Sparkles, Check } from 'lucide-react'
import { Badge, Button, Card, CardContent, EmptyState, Icon, Input, LoadingState, PageHeader, StateBanner, Textarea, cn } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { useFormatters } from '@/shared/intl'
import { useGoals, useCreateGoal, useGoalRollups, useUpdateGoal } from '../hooks/useGoals'
import { partitionGoals, statusMeta, formatUsdCents } from '../lib/goalGroups'
import { verdictHeadline } from '../lib/verdictView'
import { deadlineView } from '../lib/goalDeadline'
import { CrewStack } from '@/shared/components/CrewStack'
import { useDetailParam } from '@/shared/resource-view'
import { GoalDetailPanel } from '../components/GoalDetailPanel'
import type { FeedActor, Goal, GoalRollup } from '../api/types'

// next-UX P2 (M2), frame #f9 — the Goals home. Lists the workspace's goals (in-progress vs recently
// closed) and proposes new ones. A new goal lands as `proposed`; the charter/ALIGN activation gate +
// per-goal rollups (tasks/cost/learnings) are later increments — this is the list + propose surface.
export function GoalsHomePage() {
  const { wsId = '' } = useParams()
  const { data: goals, isLoading, isError, error, refetch, isPlaceholderData } = useGoals(wsId)
  const { data: rollups } = useGoalRollups(wsId)
  const createGoal = useCreateGoal(wsId)
  const updateGoal = useUpdateGoal(wsId)
  const goalDetail = useDetailParam('goal')

  // Activate a proposed goal — the human's "OK, go" on a proposal (theirs or an agent's project_propose).
  // PATCH status → active; the goal moves out of the needs-your-OK lane into in-progress.
  const activate = (id: string) =>
    updateGoal.mutate({ id, patch: { status: 'active' } }, {
      onSuccess: (g) => toast.success('Goal activated', { description: g.title }),
      onError: (err) => toast.error('Could not activate the goal', { description: extractApiErrorMessage(err) }),
    })

  // goalId → rollup. Absent until the rollups query lands (cards just show no stats meanwhile).
  const rollupOf = new Map<string, GoalRollup>((rollups ?? []).map((r) => [r.goalId, r]))

  const [title, setTitle] = useState('')
  const [detail, setDetail] = useState('')

  const propose = (e: FormEvent) => {
    e.preventDefault()
    const t = title.trim()
    if (!t) return
    createGoal.mutate(
      { title: t, detail: detail.trim() || null },
      {
        onSuccess: (g) => { setTitle(''); setDetail(''); toast.success('Goal proposed', { description: g.title }) },
        onError: (err) => toast.error('Could not propose the goal', { description: extractApiErrorMessage(err) }),
      },
    )
  }

  const { proposed, open, closed } = partitionGoals(goals ?? [])

  return (
    <WorkspaceShell subpath="goals">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader
            icon={Target}
            title="Goals"
            description="The intent your crew threads work, cost, and learnings through. Propose a goal; it starts as a proposal until it's aligned."
          />

          {/* The page fills the panel (full-bleed) so the goal grid uses the width;
              the compose form constrains itself to a focused column — a 1200px-wide
              title input reads as unpolished. */}
          <form onSubmit={propose} className="mt-6 flex max-w-3xl flex-col gap-2 rounded-lg border border-border bg-card/40 p-4">
            <Input
              aria-label="Goal title"
              placeholder="What outcome are we after? (e.g. Ship the billing portal)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={255}
            />
            <Textarea
              aria-label="Goal detail (optional)"
              placeholder="Optional — what does done look like?"
              value={detail}
              onChange={(e) => setDetail(e.target.value)}
              rows={2}
            />
            <div className="flex justify-end">
              <Button type="submit" disabled={!title.trim() || createGoal.isPending}>
                <Icon icon={Plus} size="sm" className="mr-1.5" />
                {createGoal.isPending ? 'Proposing…' : 'Propose goal'}
              </Button>
            </div>
          </form>

          {isLoading ? (
            <LoadingState block label="Loading goals…" className="py-12" />
          ) : isError ? (
            <StateBanner tone="error" title="Couldn’t load goals" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: refetch }} className="mt-6" />
          ) : (goals?.length ?? 0) === 0 ? (
            <EmptyState icon={Target} title="No goals yet" description="Propose your first goal above." variant="bare" className="mt-6" />
          ) : (
            <div className={cn('mt-8 space-y-8', scopePendingClass(isPlaceholderData))} aria-busy={isPlaceholderData}>
              <ProposedSection goals={proposed} wsId={wsId} onActivate={activate} activating={updateGoal.isPending} onOpen={goalDetail.open} />
              <GoalSection title="In progress" goals={open} rollupOf={rollupOf} onOpen={goalDetail.open} />
              <GoalSection title="Recently closed" goals={closed} rollupOf={rollupOf} onOpen={goalDetail.open} />
            </div>
          )}
        </div>
      </div>

      <GoalDetailPanel goals={goals ?? []} wsId={wsId} param={goalDetail} loading={isLoading} />
    </WorkspaceShell>
  )
}

// The "needs your OK" lane — proposed goals (a human's or an agent's project_propose) awaiting a go-ahead.
// Surfaced ABOVE in-progress so a proposal can't sit unseen. Activate flips it to active in place; Review
// opens the HUB to refine or decline (close → abandoned). The Activate button is a sibling of the title
// link (never nested inside an anchor — invalid + un-clickable).
function ProposedSection({ goals, wsId, onActivate, activating, onOpen }: {
  goals: Goal[]; wsId: string; onActivate: (id: string) => void; activating: boolean; onOpen: (id: string) => void
}) {
  if (goals.length === 0) return null
  return (
    <section>
      <h2 className="mb-2 inline-flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <Icon icon={Sparkles} size="xs" /> Proposed · needs your OK
      </h2>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {goals.map((g) => (
          <li key={g.id}>
            <Card className="h-full">
              <CardContent className="flex h-full flex-col p-4">
                <div className="mb-1 flex items-start justify-between gap-2">
                  <button type="button" onClick={() => onOpen(g.id)} className="min-w-0 flex-1 truncate text-left text-sm font-semibold hover:underline">{g.title}</button>
                  <Badge variant="secondary" className="shrink-0">Proposed</Badge>
                </div>
                {g.detail && <p className="line-clamp-2 text-xs text-muted-foreground">{g.detail}</p>}
                <div className="mt-auto flex items-center gap-2 pt-3">
                  <Button size="sm" disabled={activating} onClick={() => onActivate(g.id)}>
                    <Icon icon={Check} size="xs" className="mr-1" /> Activate
                  </Button>
                  <Button asChild size="sm" variant="ghost">
                    <Link to={`/workspaces/${wsId}/goals/${g.id}`}>Review</Link>
                  </Button>
                </div>
              </CardContent>
            </Card>
          </li>
        ))}
      </ul>
    </section>
  )
}

function GoalSection({ title, goals, rollupOf, onOpen }: { title: string; goals: Goal[]; rollupOf: Map<string, GoalRollup>; onOpen: (id: string) => void }) {
  if (goals.length === 0) return null
  return (
    <section>
      <h2 className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">{title}</h2>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {goals.map((g) => {
          const meta = statusMeta(g.status)
          // frame 27 — the crew of humans (●) + agents (▢) + the deadline boundary on the card face.
          // Kinds are resolved server-side (identity.principals); system entries are already dropped.
          const crew = (rollupOf.get(g.id)?.crew ?? [])
            .filter((a): a is FeedActor & { kind: 'human' | 'agent' } => a.kind !== 'system')
            .map((a) => ({ id: a.principalId ?? a.label, label: a.label, kind: a.kind }))
          const dl = deadlineView(g.charter, Date.now())
          return (
            <li key={g.id}>
              <button type="button" onClick={() => onOpen(g.id)} className="block h-full w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-lg">
                <Card className={cn('h-full transition-colors hover:bg-muted/30', !meta.open && 'opacity-80')}>
                  <CardContent className="p-4">
                    <div className="mb-1 flex items-start justify-between gap-2">
                      <p className="min-w-0 flex-1 truncate text-sm font-semibold">{g.title}</p>
                      <Badge variant={meta.badge} className="shrink-0">{meta.label}</Badge>
                    </div>
                    {g.detail && <p className="line-clamp-2 text-xs text-muted-foreground">{g.detail}</p>}
                    {/* frame #f9 — the "recently shipped — 2-D verdict" line on closed cards. */}
                    {g.verdict && <p className="mt-1.5 text-code-xs font-medium text-foreground/80">{verdictHeadline(g.verdict)}</p>}
                    <RollupChips rollup={rollupOf.get(g.id)} />
                    {(crew.length > 0 || dl.deadline) && (
                      <div className="mt-2.5 flex items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                        <CrewStack crew={crew} max={4} />
                        {dl.deadline && (
                          <span className={cn('shrink-0 text-code-xs', dl.tone === 'over' ? 'text-destructive' : dl.tone === 'warning' ? 'text-warning' : 'text-muted-foreground')}>
                            {dl.label}
                          </span>
                        )}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}

// Spend + learnings chips — shown only when there's something linked (graceful-degrade: a goal with
// no attributed work yet shows no chips rather than "$0.00 · 0 learnings" noise).
function RollupChips({ rollup }: { rollup?: GoalRollup }) {
  const fmt = useFormatters()
  if (!rollup) return null
  const chips: Array<{ icon: typeof DollarSign; label: string }> = []
  if (rollup.tasksTotal > 0) chips.push({ icon: ListChecks, label: `${rollup.tasksDone}/${rollup.tasksTotal} tasks` })
  if (rollup.costUsdCents > 0) chips.push({ icon: DollarSign, label: formatUsdCents(rollup.costUsdCents, fmt.ctx.locale) })
  if (rollup.learnings > 0) chips.push({ icon: Lightbulb, label: `${rollup.learnings} learning${rollup.learnings === 1 ? '' : 's'}` })
  if (chips.length === 0) return null
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-code-xs text-muted-foreground">
      {chips.map((c) => (
        <span key={c.label} className="inline-flex items-center gap-1">
          <Icon icon={c.icon} size="xs" /> {c.label}
        </span>
      ))}
    </div>
  )
}
