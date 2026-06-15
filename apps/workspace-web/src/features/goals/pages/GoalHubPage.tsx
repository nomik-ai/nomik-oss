import { useState, type FormEvent, type ReactNode } from 'react'
import { Link, useParams } from 'react-router'
import { toast } from 'sonner'
import { ArrowLeft, DollarSign, Lightbulb, Workflow, ShieldCheck, ListChecks, Plus, RotateCcw, Users, MessagesSquare, Gauge, Pencil, Hash, Lock } from 'lucide-react'
import { Badge, Button, Card, CardContent, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Icon, Input, Label, LoadingState, PageHeader, ProgressMeter, SimpleSelect, StateBanner, StatusChip, Textarea, cn, type StatusKind } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { timeAgo } from '@/shared/lib/time'
import { useFormatters } from '@/shared/intl'
import { useGoal, useGoalHub, useGoalRollups, useSubGoals, useUpdateGoal, useCreateGoal, useCloseGoal } from '../hooks/useGoals'
import { useResolveApproval } from '@/features/agents/hooks/useApprovals'
import { useChannels, useAgents, useCreateGroup } from '@/features/agents/hooks/useAgentMessaging'
import { useQuery } from '@tanstack/react-query'
import { connectionsApi } from '@/features/connectors/manage/api/connectionsApi'
import { useChannelNavigation } from '@/features/agents/hooks/useChannelNavigation'
import { CreateGroupDialog } from '@/features/agents/components/CreateGroupDialog'
import type { ChannelSummary } from '@/features/agents/types'
import { statusMeta, formatUsdCents } from '../lib/goalGroups'
import { completionMeta, achievementMeta, verdictHeadline } from '../lib/verdictView'
import { budgetView, readBudgetUsd, withBudget } from '../lib/goalBudget'
import { deadlineView, readDeadline, withDeadline } from '../lib/goalDeadline'
import { readObjective, withObjective } from '../lib/goalCharter'
import { metricTargetLabel, formatMetricValue } from '../lib/metricView'
import type { FeedActor, Goal, GoalHubApproval, GoalHubFeedItem, GoalMetric, GoalStatus, GoalVerdict, MetricComparator, MetricSource, MetricState } from '../api/types'

// next-UX P2/P3, frame f10 — the Goal HUB. Scoreband (status control while open, the 2-D verdict once
// closed) + the rollup dashboard + the sub-goal tree. The cross-primitive panes (board/approvals/
// conversation/metric, joined by goal_id/channel_id) light up once goal_id is stamped on the work rows.
// The two terminal states (done/abandoned) are reached only via Close, so a 2-D verdict is recorded.
const OPEN_STATUSES: GoalStatus[] = ['proposed', 'active', 'blocked']

export function GoalHubPage() {
  const { wsId = '', goalId = '' } = useParams()
  const fmt = useFormatters()
  // The detail envelope: the goal + its two live, server-computed states (the metric reading + the
  // boundary spend/clock). We read the goal off it; metricState feeds the scoreband's live metric box.
  const { data: detail, isLoading, isError } = useGoal(wsId, goalId)
  const goal = detail?.goal
  const metricState = detail?.metricState ?? null
  const { data: rollups } = useGoalRollups(wsId)
  const { data: hub, isLoading: hubLoading, isError: hubError } = useGoalHub(wsId, goalId)
  const { data: subGoals } = useSubGoals(wsId, goalId)
  const updateGoal = useUpdateGoal(wsId)
  const createGoal = useCreateGoal(wsId)
  const closeGoal = useCloseGoal(wsId)
  // frame 28 — the Approvals window is a live "needs you": resolve a held action inline (approve →
  // the platform executes it server-side, D-AG-5). Resolves by id (hub approvals are PG records).
  const { resolve: resolveApproval, resolvingId: resolvingApprovalId } = useResolveApproval()

  const [subTitle, setSubTitle] = useState('')

  const rollup = rollups?.find((r) => r.goalId === goalId)

  const setStatus = (status: GoalStatus) => {
    if (!goal || goal.status === status) return
    updateGoal.mutate({ id: goalId, patch: { status } }, {
      onError: (err) => toast.error('Could not update status', { description: extractApiErrorMessage(err) }),
    })
  }

  const close = (outcome: 'done' | 'abandoned', note: string) => {
    closeGoal.mutate({ id: goalId, input: { outcome, note: note.trim() || null } }, {
      onSuccess: () => toast.success(outcome === 'done' ? 'Goal closed' : 'Goal abandoned'),
      onError: (err) => toast.error('Could not close the goal', { description: extractApiErrorMessage(err) }),
    })
  }

  const reopen = () => {
    updateGoal.mutate({ id: goalId, patch: { status: 'active' } }, {
      onError: (err) => toast.error('Could not re-open', { description: extractApiErrorMessage(err) }),
    })
  }

  const proposeSub = (e: FormEvent) => {
    e.preventDefault()
    const t = subTitle.trim()
    if (!t) return
    createGoal.mutate({ title: t, parentGoalId: goalId }, {
      onSuccess: (g) => { setSubTitle(''); toast.success('Sub-goal proposed', { description: g.title }) },
      onError: (err) => toast.error('Could not propose the sub-goal', { description: extractApiErrorMessage(err) }),
    })
  }

  return (
    <WorkspaceShell subpath="goals">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <Link to={`/workspaces/${wsId}/goals`} className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
            <Icon icon={ArrowLeft} size="sm" /> Back to goals
          </Link>

          {isLoading ? (
            <LoadingState block label="Loading goal…" className="py-12" />
          ) : isError || !goal ? (
            <StateBanner tone="error" title="This goal couldn’t be loaded" body="It may have been removed, or you may not have access." />
          ) : (
            <div className="space-y-6">
              <GoalDefinition
                goal={goal}
                saving={updateGoal.isPending}
                onSave={(patch) =>
                  updateGoal.mutate({ id: goalId, patch }, {
                    onError: (err) => toast.error('Could not save the goal', { description: extractApiErrorMessage(err) }),
                  })}
              />

              {/* Scoreband — the 2-D verdict once closed, else status control + close. */}
              {goal.verdict ? (
                <VerdictCard verdict={goal.verdict} status={goal.status} onReopen={reopen} reopening={updateGoal.isPending} />
              ) : (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center gap-1.5">
                    {OPEN_STATUSES.map((s) => {
                      const meta = statusMeta(s)
                      const current = goal.status === s
                      return (
                        <Button
                          key={s}
                          size="sm"
                          variant={current ? 'default' : 'outline'}
                          disabled={updateGoal.isPending}
                          onClick={() => setStatus(s)}
                          aria-pressed={current}
                        >
                          {meta.label}
                        </Button>
                      )
                    })}
                  </div>
                  <CloseControl onClose={close} pending={closeGoal.isPending} />
                </div>
              )}

              {/* Scoreband (frame 28 anno 1) — the goal's health in one line: the three boundaries
                  metric (verifiable) · budget (pause-and-ask) · time. Replaces the 5-stat rollup —
                  the per-axis counts now live in the threaded windows below (the items, not totals). */}
              <div className="grid gap-2 sm:grid-cols-3">
                <MetricBox
                  wsId={wsId}
                  metric={goal.metric ?? null}
                  metricState={metricState}
                  verdict={goal.verdict}
                  onSave={(m) =>
                    updateGoal.mutate({ id: goalId, patch: { metric: m } }, {
                      onError: (err) => toast.error(m ? 'Could not save the metric' : 'Could not clear the metric', { description: extractApiErrorMessage(err) }),
                    })}
                  saving={updateGoal.isPending}
                />
                <BudgetBox
                  charter={goal.charter}
                  spentUsdCents={rollup?.costUsdCents ?? 0}
                  onSave={(budgetUsd) =>
                    updateGoal.mutate(
                      { id: goalId, patch: { charter: withBudget(goal.charter, budgetUsd) } },
                      { onError: (err) => toast.error('Could not save the budget', { description: extractApiErrorMessage(err) }) },
                    )}
                  saving={updateGoal.isPending}
                />
                <TimeBox
                  charter={goal.charter}
                  onSave={(deadline) =>
                    updateGoal.mutate(
                      { id: goalId, patch: { charter: withDeadline(goal.charter, deadline) } },
                      { onError: (err) => toast.error('Could not save the deadline', { description: extractApiErrorMessage(err) }) },
                    )}
                  saving={updateGoal.isPending}
                />
              </div>

              {/* The threaded windows + the progress feed (frame #f9) — the live rows each axis
                  has linked to this goal (a LENS over them — every row deep-links to its own
                  surface), beside one interleaved newest-first work feed. */}
              {hubLoading ? (
                <LoadingState block label="Loading activity…" className="py-8" />
              ) : hubError ? (
                <StateBanner tone="error" title="Couldn’t load this goal’s activity" body="The threaded windows and progress feed are temporarily unavailable." />
              ) : hub ? (
                <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <HubWindow icon={Users} title="Crew" empty="No crew yet.">
                      {(hub.crew ?? []).map((c, i) => (
                        <HubRow
                          key={c.principalId ?? `${c.kind}-${c.label}-${i}`}
                          to={`/workspaces/${wsId}/fleet?goal=${goalId}`}
                          title={c.label}
                          right={<ActorMark actor={c} />}
                        />
                      ))}
                    </HubWindow>
                    <HubWindow icon={ListChecks} title="Tasks" empty="No tasks linked yet.">
                      {hub.tasks.map((t) => (
                        <HubRow
                          key={t.taskId}
                          to={`/workspaces/${wsId}/board?goal=${goalId}`}
                          title={t.title}
                          right={<StatusChip status={taskState(t.state)} label={t.state.replace(/_/g, ' ')} />}
                        />
                      ))}
                    </HubWindow>
                    <HubWindow
                      icon={ShieldCheck}
                      title="Approvals"
                      empty="No approvals raised."
                      // Money-bordered when a money gate is waiting on you (frame 28 — the consequential-spend signal).
                      className={hub.approvals.some((a) => a.status === 'pending' && a.riskCategory === 'money') ? 'border-signature/50' : undefined}
                    >
                      {hub.approvals.map((a) => (
                        <ApprovalHubRow key={a.id} wsId={wsId} a={a} onResolve={resolveApproval} resolvingId={resolvingApprovalId} />
                      ))}
                    </HubWindow>
                    {/* frame 28 — the goal's scoped discussion (the project↔channel 1:1 join). Create a
                        channel for the crew or link an existing one; the binding is goal.channelId (mig 246). */}
                    <GoalConversation
                      goal={goal}
                      binding={updateGoal.isPending}
                      onBind={(channelId) =>
                        updateGoal.mutate({ id: goalId, patch: { channelId } }, {
                          onError: (err) => toast.error(channelId ? 'Could not link the channel' : 'Could not unlink', { description: extractApiErrorMessage(err) }),
                        })}
                    />
                    <HubWindow icon={Workflow} title="Workflow runs" empty="No runs attributed.">
                      {hub.runs.map((r) => (
                        <HubRow
                          key={r.id}
                          to={`/workspaces/${wsId}/workflow-runs/${r.id}`}
                          title={`run · ${formatUsdCents(r.costUsdCents, fmt.ctx.locale)}`}
                          right={<StatusChip status={runState(r.status)} label={r.status.replace(/_/g, ' ')} />}
                        />
                      ))}
                    </HubWindow>
                    {/* frame 28 — the metric's PROVENANCE: where the verifiable number is read from
                        (internal rollup · manual reading · a bound connector's automation — never the agent). */}
                    <MetricSourceWindow wsId={wsId} metric={goal.metric ?? null} metricState={metricState} />
                    <HubWindow icon={Lightbulb} title="Learnings" empty="No learnings captured yet.">
                      {hub.learnings.map((k) => (
                        <HubRow
                          key={k.id}
                          to={`/workspaces/${wsId}/knowledge/${k.id}`}
                          title={k.title}
                          right={<span className="text-code-xs text-muted-foreground">{k.type}</span>}
                        />
                      ))}
                    </HubWindow>
                  </div>
                  <section aria-label="Progress feed">
                    <h2 className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Progress</h2>
                    <ol className="space-y-2 border-l border-border pl-3">
                      {hub.feed.map((f) => <FeedRow key={`${f.kind}-${f.ref}-${f.at}`} item={f} />)}
                    </ol>
                  </section>
                </div>
              ) : null}

              {/* Sub-goal tree. */}
              <section>
                <h2 className="mb-2 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">Sub-goals</h2>
                <form onSubmit={proposeSub} className="mb-3 flex gap-2">
                  <Input
                    aria-label="Sub-goal title"
                    placeholder="Break this down… (propose a sub-goal)"
                    value={subTitle}
                    onChange={(e) => setSubTitle(e.target.value)}
                    maxLength={255}
                  />
                  <Button type="submit" disabled={!subTitle.trim() || createGoal.isPending} className="shrink-0">
                    <Icon icon={Plus} size="xs" className="mr-1" /> Add
                  </Button>
                </form>
                {(subGoals?.length ?? 0) === 0 ? (
                  <p className="text-sm text-muted-foreground">No sub-goals yet.</p>
                ) : (
                  <ul className="grid gap-2">
                    {subGoals!.map((sg) => <SubGoalRow key={sg.id} wsId={wsId} goal={sg} />)}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

// ── HUB windows + feed (frame #f9) ────────────────────────────────────────────────────────────────

// Map each axis's state words onto the 9-state vocabulary (frame 14 — one language everywhere).
const taskState = (s: string): StatusKind =>
  s === 'done' ? 'ok' : s === 'in_progress' || s === 'doing' ? 'working' : s === 'review' || s === 'in_review' ? 'approval' : s === 'blocked' ? 'blocked' : 'resting'
const approvalState = (s: string): StatusKind =>
  s === 'pending' ? 'approval' : s === 'approved' || s === 'executed' ? 'ok' : s === 'carrying_out' ? 'working' : s === 'denied' || s === 'failed' ? 'error' : 'offline'
const runState = (s: string): StatusKind =>
  s === 'running' || s === 'pending' ? 'working' : s === 'success' ? 'ok' : s === 'gated' || s === 'waiting' ? 'approval' : s === 'failed' || s === 'timed_out' || s === 'budget_exceeded' ? 'error' : 'offline'

const FEED_KIND_ICON: Record<GoalHubFeedItem['kind'], typeof DollarSign> = {
  task: ListChecks,
  approval: ShieldCheck,
  run: Workflow,
  learning: Lightbulb,
}

// frame f10 — the ●/▢ accountability marker. The KIND is resolved server-side (identity.principals);
// the FE only paints it: ● an agent acted, ▢ a person acted, a muted dot for a system origin
// (schedule/webhook). Never resolve the raw id here — the four feed legs store it four different ways.
const ACTOR_DOT: Record<FeedActor['kind'], string> = {
  agent: 'bg-signature',                   // ● filled
  human: 'border border-muted-foreground', // ▢ hollow ring
  system: 'bg-muted-foreground/40',        // muted
}
const ACTOR_NOUN: Record<FeedActor['kind'], string> = { agent: 'agent', human: 'person', system: 'system' }

function ActorMark({ actor, withLabel = false }: { actor: FeedActor; withLabel?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1 align-middle" title={`${actor.label} · ${ACTOR_NOUN[actor.kind]}`}>
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', ACTOR_DOT[actor.kind])} />
      <span className="truncate">{withLabel ? actor.label : ACTOR_NOUN[actor.kind]}</span>
    </span>
  )
}

function HubWindow({ icon, title, empty, cta, className, children = [] }: { icon: typeof DollarSign; title: string; empty: string; cta?: ReactNode; className?: string; children?: ReactNode[] }) {
  return (
    <Card className={className}>
      <CardContent className="p-3">
        <h3 className="mb-2 inline-flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Icon icon={icon} size="xs" /> {title}
        </h3>
        {children.length === 0 ? (
          <div className="space-y-2">
            <p className="text-code-xs text-muted-foreground">{empty}</p>
            {cta}
          </div>
        ) : (
          <ul className="space-y-1">{children}</ul>
        )}
      </CardContent>
    </Card>
  )
}

function HubRow({ to, title, right }: { to: string; title: string; right: ReactNode }) {
  return (
    <li>
      <Link to={to} className="flex items-center justify-between gap-2 rounded px-1.5 py-1 transition-colors hover:bg-accent/50">
        <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
        <span className="shrink-0">{right}</span>
      </Link>
    </li>
  )
}

// frame 28 — a row in the "needs you" Approvals window. A PENDING gate carries inline Approve/Hold
// (approve → the platform executes the held action server-side, D-AG-5); a resolved one shows its
// status. Money gates get a $ marker; the window border carries the consequential-spend signal.
function ApprovalHubRow({ wsId, a, onResolve, resolvingId }: {
  wsId: string
  a: GoalHubApproval
  onResolve: (id: string, decision: 'approve' | 'deny') => void
  resolvingId: string | undefined
}) {
  const pending = a.status === 'pending'
  const busy = resolvingId === a.id
  return (
    <li className="flex items-center justify-between gap-2 rounded px-1.5 py-1">
      <Link to={`/workspaces/${wsId}/approvals`} className="min-w-0 flex-1 truncate text-sm hover:underline" title={a.summary}>
        {a.riskCategory === 'money' && <Icon icon={DollarSign} size="xs" className="mr-0.5 inline text-signature" />}
        {a.summary}
      </Link>
      {pending ? (
        <span className="flex shrink-0 gap-1">
          <Button size="sm" className="h-6 px-1.5 text-code-xs" disabled={busy} onClick={() => onResolve(a.id, 'approve')}>Approve</Button>
          <Button size="sm" variant="outline" className="h-6 px-1.5 text-code-xs" disabled={busy} onClick={() => onResolve(a.id, 'deny')}>Hold</Button>
        </span>
      ) : (
        <StatusChip status={approvalState(a.status)} label={a.status.replace(/_/g, ' ')} />
      )}
    </li>
  )
}

function FeedRow({ item }: { item: GoalHubFeedItem }) {
  const fmt = useFormatters()
  return (
    <li className="text-sm">
      <span className="inline-flex items-center gap-1.5">
        <Icon icon={FEED_KIND_ICON[item.kind]} size="xs" className="shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">{item.title}</span>
      </span>
      <span className="block pl-5 text-code-xs text-muted-foreground">
        {item.actor && <><ActorMark actor={item.actor} withLabel /> · </>}
        {item.state.replace(/_/g, ' ')} · {timeAgo(item.at)}
        {item.cost != null && <> · <span className="tabular-nums">{formatUsdCents(item.cost, fmt.ctx.locale)}</span></>}
      </span>
    </li>
  )
}

// Scoreband boxes (frame 28 anno 1) — the three boundaries. metric (the achievement axis) is set on the
// goal (PATCH metric) and read LIVE by the platform — internal sources off this goal's work rows, 'manual'
// off the latest recorded reading; budget + time are set on the charter (free JSONB, no migration) and
// track with the graduated 9-state tone (warn near, error over/overdue).
const METER_TONE: Record<'ok' | 'warning' | 'over' | 'none', 'default' | 'ok' | 'warning' | 'over'> = {
  ok: 'ok', warning: 'warning', over: 'over', none: 'default',
} as const

function ScoreBox({ cap, children }: { cap: string; children: ReactNode }) {
  return (
    <Card><CardContent className="space-y-1.5 p-3">
      <div className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">{cap}</div>
      {children}
    </CardContent></Card>
  )
}

// metric (the achievement axis) — set the goal's verifiable number, then watch it move. The platform
// reads the value (never the agent): internal sources live off this goal's work rows, 'manual' off the
// latest recorded reading. While open the box shows live value / target + the grade close would record
// right now; once closed it shows the recorded verdict number.
const METRIC_SOURCE_OPTIONS: { value: MetricSource; label: string }[] = [
  { value: 'tasks_done', label: 'Tasks done' },
  { value: 'tasks_total', label: 'Tasks total' },
  { value: 'approvals', label: 'Approvals' },
  { value: 'workflow_runs', label: 'Workflow runs' },
  { value: 'learnings', label: 'Learnings' },
  { value: 'cost_usd_cents', label: 'Cost (USD cents)' },
  { value: 'connector', label: 'External connector' },
  { value: 'manual', label: 'Manual / external reading' },
]
const METRIC_COMPARATOR_OPTIONS: { value: MetricComparator; label: string }[] = [
  { value: '>=', label: '≥ at least' },
  { value: '<=', label: '≤ at most' },
  { value: '==', label: '= exactly' },
]
const METRIC_SOURCE_HINT: Record<MetricSource, string> = {
  tasks_done: 'Read live off this goal’s done board tasks.',
  tasks_total: 'Read live off this goal’s total board tasks.',
  approvals: 'Read live off this goal’s approvals.',
  workflow_runs: 'Read live off this goal’s workflow runs.',
  learnings: 'Read live off this goal’s captured learnings.',
  cost_usd_cents: 'Read live off this goal’s agent spend (in cents).',
  connector: 'Read from a connected app — its automation records the reading (never the agent).',
  manual: 'Recorded by you or a connector via the readings API — never the agent.',
}
// A stable key derived from the label (the metric.key contract) — preserved across edits.
const metricKeyFromLabel = (label: string): string =>
  label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'metric'

function MetricBox({ wsId, metric, metricState, verdict, onSave, saving }: {
  wsId: string
  metric: GoalMetric | null
  metricState: MetricState | null
  verdict: GoalVerdict | null
  onSave: (metric: GoalMetric | null) => void
  saving: boolean
}) {
  const fmt = useFormatters()
  const [editing, setEditing] = useState(false)
  const closed = !!verdict
  // The number to show: the recorded verdict value once closed, else the live platform read.
  const value = closed ? verdict?.metric?.value ?? null : metricState?.value ?? null
  const achievement = closed ? verdict?.achievement ?? 'unmeasured' : metricState?.achievement ?? 'unmeasured'
  const a = achievementMeta(achievement)
  return (
    <ScoreBox cap="metric">
      {metric ? (
        <>
          <div className="text-xl font-semibold tabular-nums">
            {value !== null ? formatMetricValue(value, metric.unit, fmt.ctx.locale) : '—'}
            <span className="text-sm font-normal text-muted-foreground"> / {metricTargetLabel(metric, fmt.ctx.locale)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-code-xs text-muted-foreground">
              <span className="truncate">{metric.label}</span>
              <Badge variant={a.badge}>{a.label}</Badge>
            </span>
            {!closed && (
              <Button size="sm" variant="ghost" className="h-6 shrink-0 px-1.5 text-code-xs" onClick={() => setEditing(true)}>Edit</Button>
            )}
          </div>
        </>
      ) : closed ? (
        <>
          <div className="text-sm font-medium text-muted-foreground">Not measured</div>
          <p className="text-code-xs text-muted-foreground">No metric was set for this goal.</p>
        </>
      ) : (
        <button type="button" onClick={() => setEditing(true)} className="text-sm text-muted-foreground hover:text-foreground">No metric — set one</button>
      )}
      {editing && (
        <MetricDialog wsId={wsId} metric={metric} saving={saving} onClose={() => setEditing(false)} onSave={(m) => { onSave(m); setEditing(false) }} />
      )}
    </ScoreBox>
  )
}

// The metric editor (D-GOAL-3/10) — define the verifiable number: a label, the source the platform reads
// it from, and a target (comparator + value); unit/baseline are display sugar. The 'connector' source
// binds a connected app (its automation records readings). A human member governs this — there is no
// agent path. Saving null clears the metric.
function MetricDialog({ wsId, metric, onSave, onClose, saving }: {
  wsId: string
  metric: GoalMetric | null
  onSave: (metric: GoalMetric | null) => void
  onClose: () => void
  saving: boolean
}) {
  const [label, setLabel] = useState(metric?.label ?? '')
  const [source, setSource] = useState<MetricSource>(metric?.source ?? 'tasks_done')
  const [comparator, setComparator] = useState<MetricComparator>(metric?.comparator ?? '>=')
  const [target, setTarget] = useState(metric ? String(metric.target) : '')
  const [unit, setUnit] = useState(metric?.unit ?? '')
  const [baseline, setBaseline] = useState(metric?.baseline != null ? String(metric.baseline) : '')
  const [connectorId, setConnectorId] = useState(metric?.connectorId ?? '')

  // The workspace's active connections — only fetched when binding a connector source.
  const { data: bindings } = useQuery({
    queryKey: ['connector-bindings', wsId] as const,
    queryFn: () => connectionsApi.listBindings(wsId),
    enabled: source === 'connector' && !!wsId,
  })
  const connectorOptions = (bindings ?? []).filter((b) => b.status === 'active').map((b) => ({ value: b.id, label: b.label ? `${b.kind} · ${b.label}` : b.kind }))

  const targetNum = Number(target.trim())
  const valid = label.trim().length > 0 && target.trim() !== '' && Number.isFinite(targetNum) && (source !== 'connector' || !!connectorId)
  const save = () => {
    if (!valid) return
    const baseNum = baseline.trim() === '' ? null : Number(baseline.trim())
    onSave({
      key: metric?.key ?? metricKeyFromLabel(label),
      label: label.trim(),
      target: targetNum,
      comparator,
      source,
      unit: unit.trim() || null,
      baseline: baseNum !== null && Number.isFinite(baseNum) ? baseNum : null,
      // connectorId only rides with a connector source (the server rejects it on any other).
      connectorId: source === 'connector' ? connectorId : null,
    })
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{metric ? 'Edit metric' : 'Set a metric'}</DialogTitle>
          <DialogDescription>The goal’s verifiable number. The platform reads the value — the agent never asserts it.</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1">
            <Label htmlFor="metric-label">Label</Label>
            <Input id="metric-label" value={label} maxLength={120} placeholder="e.g. Open tickets" onChange={(e) => setLabel(e.target.value)} />
          </div>
          <div className="space-y-1">
            <Label htmlFor="metric-source">Source</Label>
            <SimpleSelect id="metric-source" value={source} onValueChange={(v) => setSource(v as MetricSource)} options={METRIC_SOURCE_OPTIONS} />
            <p className="text-code-xs text-muted-foreground">{METRIC_SOURCE_HINT[source]}</p>
          </div>
          {source === 'connector' && (
            <div className="space-y-1">
              <Label htmlFor="metric-connector">Connection</Label>
              {connectorOptions.length > 0 ? (
                <SimpleSelect id="metric-connector" value={connectorId} onValueChange={setConnectorId} options={connectorOptions} placeholder="Pick a connected app" />
              ) : (
                <p className="text-code-xs text-muted-foreground">No active connections — <Link to={`/workspaces/${wsId}/manage/connectors`} className="underline">connect an app</Link> first, then its automation can record this metric.</p>
              )}
            </div>
          )}
          <div className="space-y-1">
            <Label>Target</Label>
            <div className="flex gap-2">
              <SimpleSelect aria-label="Comparator" value={comparator} onValueChange={(v) => setComparator(v as MetricComparator)} options={METRIC_COMPARATOR_OPTIONS} className="w-36 shrink-0" />
              <Input type="number" inputMode="decimal" aria-label="Target value" value={target} placeholder="50" onChange={(e) => setTarget(e.target.value)} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div className="space-y-1">
              <Label htmlFor="metric-unit">Unit (optional)</Label>
              <Input id="metric-unit" value={unit} maxLength={24} placeholder="$, %, count" onChange={(e) => setUnit(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="metric-baseline">Baseline (optional)</Label>
              <Input id="metric-baseline" type="number" inputMode="decimal" value={baseline} placeholder="120" onChange={(e) => setBaseline(e.target.value)} />
            </div>
          </div>
        </div>
        <div className="mt-1 flex items-center justify-between gap-2">
          {metric ? (
            <Button size="sm" variant="ghost" className="text-destructive" disabled={saving} onClick={() => onSave(null)}>Clear metric</Button>
          ) : <span />}
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={onClose}>Cancel</Button>
            <Button size="sm" disabled={!valid || saving} onClick={save}>{saving ? 'Saving…' : 'Save'}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// frame 28 — the metric's PROVENANCE window: where the goal's verifiable number is read from. Internal
// sources read live off the work rows; 'connector' reads the latest reading a bound app's automation
// records; 'manual' the latest human/connector reading. Honest about whether a reading exists yet.
function MetricSourceWindow({ wsId, metric, metricState }: { wsId: string; metric: GoalMetric | null; metricState: MetricState | null }) {
  const fmt = useFormatters()
  const latest = metricState?.value != null ? formatMetricValue(metricState.value, metric?.unit ?? null, fmt.ctx.locale) : null
  return (
    <Card>
      <CardContent className="p-3">
        <h3 className="mb-2 inline-flex items-center gap-1.5 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
          <Icon icon={Gauge} size="xs" /> Metric source
        </h3>
        {!metric ? (
          <p className="text-code-xs text-muted-foreground">No metric set — define one in the scoreband above. Internal sources read live off this goal’s work; pick “External connector” to bind a connected app.</p>
        ) : metric.source === 'connector' ? (
          <div className="space-y-1.5 text-code-xs">
            <p className="text-foreground/80">Reads from a <span className="font-medium">connected app</span> — its automation records the reading; the platform reads that value, never the agent.</p>
            <p className="text-muted-foreground">{latest != null ? `Latest reading: ${latest}` : 'No reading recorded yet — it lights here once the connector’s automation records one.'}</p>
            <Button asChild size="sm" variant="outline"><Link to={`/workspaces/${wsId}/manage/connectors`}>Manage connectors</Link></Button>
          </div>
        ) : metric.source === 'manual' ? (
          <p className="text-code-xs text-muted-foreground">Recorded via the readings API (a human or a connector job). {latest != null ? `Latest: ${latest}.` : 'No reading yet.'}</p>
        ) : (
          <p className="text-code-xs text-muted-foreground">Read live off this goal’s work rows ({metric.source.replace(/_/g, ' ')}) — unspoofable, no connector needed.</p>
        )}
      </CardContent>
    </Card>
  )
}

function BudgetBox({
  charter, spentUsdCents, onSave, saving,
}: { charter: Record<string, unknown>; spentUsdCents: number; onSave: (b: number | null) => void; saving: boolean }) {
  const fmt = useFormatters()
  const view = budgetView(charter, spentUsdCents)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(String(readBudgetUsd(charter) ?? ''))
  const commit = () => {
    const n = Number(draft.trim())
    onSave(draft.trim() === '' || !Number.isFinite(n) || n <= 0 ? null : n)
    setEditing(false)
  }
  return (
    <ScoreBox cap="budget">
      {editing ? (
        <div className="flex items-center gap-1.5">
          <span className="text-sm text-muted-foreground">$</span>
          <Input type="number" min="0" inputMode="decimal" autoFocus aria-label="Goal budget in USD" value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
            placeholder="1500" className="h-8" />
          <Button size="sm" disabled={saving} onClick={commit}>Save</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
        </div>
      ) : view.budgetUsd === null ? (
        <button type="button" onClick={() => { setDraft(''); setEditing(true) }} className="text-sm text-muted-foreground hover:text-foreground">No budget — set one</button>
      ) : (
        <>
          <div className="text-xl font-semibold tabular-nums">
            {formatUsdCents(spentUsdCents, fmt.ctx.locale)} <span className="text-sm font-normal text-muted-foreground">/ ${fmt.number(view.budgetUsd)}</span>
          </div>
          <ProgressMeter label="Goal budget" value={Math.min(spentUsdCents, view.budgetUsd * 100)} max={view.budgetUsd * 100}
            valueText={`${formatUsdCents(spentUsdCents, fmt.ctx.locale)} of $${fmt.number(view.budgetUsd)}${view.tone === 'over' ? ' · over budget' : view.tone === 'warning' ? ' · nearing budget' : ''}`}
            tone={METER_TONE[view.tone]} size="sm" />
          <div className="flex items-center justify-between">
            <span className={cn('text-code-xs', view.tone === 'over' ? 'text-destructive' : view.tone === 'warning' ? 'text-warning' : 'text-muted-foreground')}>
              {Math.round((view.ratio ?? 0) * 100)}%{view.tone === 'over' ? ' · over' : view.tone === 'warning' ? ' · nearing' : ''}
            </span>
            <Button size="sm" variant="ghost" className="h-6 px-1.5 text-code-xs" onClick={() => { setDraft(String(view.budgetUsd)); setEditing(true) }}>Edit</Button>
          </div>
        </>
      )}
    </ScoreBox>
  )
}

// time — the deadline boundary. Stored as charter.deadline (ISO YYYY-MM-DD, the budget's twin).
function TimeBox({
  charter, onSave, saving,
}: { charter: Record<string, unknown>; onSave: (d: string | null) => void; saving: boolean }) {
  const view = deadlineView(charter, Date.now())
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(readDeadline(charter) ?? '')
  const commit = () => { onSave(draft.trim() || null); setEditing(false) }
  return (
    <ScoreBox cap="time">
      {editing ? (
        <div className="flex items-center gap-1.5">
          <Input type="date" autoFocus aria-label="Goal deadline" value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') setEditing(false) }}
            className="h-8" />
          <Button size="sm" disabled={saving} onClick={commit}>Save</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
        </div>
      ) : view.deadline === null ? (
        <button type="button" onClick={() => { setDraft(''); setEditing(true) }} className="text-sm text-muted-foreground hover:text-foreground">No deadline — set one</button>
      ) : (
        <>
          <div className={cn('text-xl font-semibold tabular-nums', view.tone === 'over' ? 'text-destructive' : view.tone === 'warning' ? 'text-warning' : '')}>{view.label}</div>
          <div className="flex items-center justify-between">
            <span className="text-code-xs text-muted-foreground">{view.deadline}</span>
            <Button size="sm" variant="ghost" className="h-6 px-1.5 text-code-xs" onClick={() => { setDraft(view.deadline ?? ''); setEditing(true) }}>Edit</Button>
          </div>
        </>
      )}
    </ScoreBox>
  )
}

// The 2-D close verdict (frame #f9 anno 3): completion × achievement, plus the blameless note. The
// achievement axis shows "Not measured" until a goal-metric connector is bound (the dormant axis).
function VerdictCard({ verdict, status, onReopen, reopening }: { verdict: GoalVerdict; status: GoalStatus; onReopen: () => void; reopening: boolean }) {
  const c = completionMeta(verdict.completion)
  const a = achievementMeta(verdict.achievement)
  return (
    <Card>
      <CardContent className="space-y-3 p-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-semibold">{verdictHeadline(verdict)}</p>
          <Badge variant={status === 'done' ? 'default' : 'outline'} className="shrink-0 capitalize">{status}</Badge>
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-code-xs">
          <span className="inline-flex items-center gap-1.5">
            <span className="text-muted-foreground">Completion</span>
            <Badge variant={c.badge}>{c.label}</Badge>
            {verdict.shipped.total > 0 && <span className="text-muted-foreground">{verdict.shipped.done}/{verdict.shipped.total} tasks</span>}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="text-muted-foreground">Achievement</span>
            <Badge variant={a.badge}>{a.label}</Badge>
            {verdict.metric && <span className="text-muted-foreground">{verdict.metric.label}</span>}
          </span>
        </div>
        {verdict.note && <p className="border-l-2 border-border pl-3 text-sm text-muted-foreground">{verdict.note}</p>}
        <Button size="sm" variant="outline" disabled={reopening} onClick={onReopen}>
          <Icon icon={RotateCcw} size="xs" className="mr-1" /> Re-open
        </Button>
      </CardContent>
    </Card>
  )
}

// Close affordance — the only path to a terminal status (so a verdict is always recorded). The client
// supplies just the outcome + an optional note; completion/achievement are computed server-side.
function CloseControl({ onClose, pending }: { onClose: (outcome: 'done' | 'abandoned', note: string) => void; pending: boolean }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  if (!open) return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Close goal…</Button>
  return (
    <Card>
      <CardContent className="space-y-2 p-4">
        <p className="text-sm font-medium">Close this goal</p>
        <Textarea
          aria-label="Close note (optional)"
          placeholder="Optional — what's the takeaway? (blameless; feeds learnings)"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          rows={2}
        />
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={pending} onClick={() => onClose('done', note)}>Mark done</Button>
          <Button size="sm" variant="outline" disabled={pending} onClick={() => onClose('abandoned', note)}>Abandon</Button>
          <Button size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
        </div>
      </CardContent>
    </Card>
  )
}

// The goal's definition (frame 10) — title · detail · objective, editable in place. The "born light,
// filled in reversibly" promise: a goal can be one line, then grow. Title/detail are first-class
// columns; the objective is the one human-editable charter field (the budget/deadline boxes' twin).
// One PATCH carries all three. Editable in any state — fixing a closed goal's wording is harmless; the
// terminal status itself stays close-only (the verdict card owns re-open).
function GoalDefinition({ goal, onSave, saving }: {
  goal: Goal
  onSave: (patch: { title: string; detail: string | null; charter: Record<string, unknown> }) => void
  saving: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState(goal.title)
  const [detail, setDetail] = useState(goal.detail ?? '')
  const [objective, setObjective] = useState(readObjective(goal.charter) ?? '')

  const begin = () => {
    // Re-seed from the current goal — it may have moved (15s poll) since the last edit.
    setTitle(goal.title)
    setDetail(goal.detail ?? '')
    setObjective(readObjective(goal.charter) ?? '')
    setEditing(true)
  }
  const commit = () => {
    const t = title.trim()
    if (!t) return
    onSave({ title: t, detail: detail.trim() || null, charter: withObjective(goal.charter, objective) })
    setEditing(false)
  }

  if (editing) {
    return (
      <Card><CardContent className="space-y-2 p-4">
        <Input aria-label="Goal title" value={title} maxLength={255} placeholder="What outcome are we after?"
          onChange={(e) => setTitle(e.target.value)} />
        <Textarea aria-label="Goal detail" value={detail} rows={2} placeholder="What does done look like? (optional)"
          onChange={(e) => setDetail(e.target.value)} />
        <Textarea aria-label="Goal objective" value={objective} rows={2} placeholder="The aligned objective + success criteria (optional)"
          onChange={(e) => setObjective(e.target.value)} />
        <div className="flex justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
          <Button size="sm" disabled={!title.trim() || saving} onClick={commit}>{saving ? 'Saving…' : 'Save'}</Button>
        </div>
      </CardContent></Card>
    )
  }

  const objectiveText = readObjective(goal.charter)
  return (
    <div className="space-y-3">
      <PageHeader
        title={goal.title}
        description={goal.detail ?? undefined}
        actions={
          <Button size="sm" variant="ghost" onClick={begin}>
            <Icon icon={Pencil} size="xs" className="mr-1" /> Edit
          </Button>
        }
      />
      {objectiveText && (
        <Card><CardContent className="p-4 text-sm">
          <span className="font-semibold">Objective: </span>{objectiveText}
        </CardContent></Card>
      )}
    </div>
  )
}

// frame 28 — the Conversation window: the goal's threaded channel (goal.channelId, the project↔channel
// 1:1 join, §3.2). Unbound → CREATE a dedicated channel (reuses CreateGroupDialog — agents/people picker,
// privacy, policy) OR LINK an existing one. Bound → the channel as a deep-link row + Unlink. The channel
// lives in NATS KV, so its title is resolved live against useChannels() (never copied onto the goal).
function GoalConversation({ goal, onBind, binding }: { goal: Goal; onBind: (channelId: string | null) => void; binding: boolean }) {
  const [mode, setMode] = useState<null | 'create' | 'link'>(null)
  const { openChannel } = useChannelNavigation()
  const { data: channels } = useChannels()
  const { data: agents } = useAgents()
  const createGroup = useCreateGroup()

  const channelId = goal.channelId ?? null
  const linked = channelId ? (channels ?? []).find((c) => c.id === channelId) : undefined

  // Bound rows: the linked channel (deep-link + Unlink); a "may have been removed" note if the id no
  // longer resolves (the channel was deleted in chat). Empty array ⇒ HubWindow shows empty + the CTAs.
  const bound: ReactNode[] = channelId
    ? [
        <li key="ch" className="flex items-center justify-between gap-2 rounded px-1.5 py-1">
          <button type="button" onClick={() => openChannel(channelId)} className="flex min-w-0 flex-1 items-center gap-1.5 text-sm hover:underline" title={linked?.title ?? channelId}>
            <Icon icon={linked?.private ? Lock : Hash} size="xs" className="shrink-0 text-muted-foreground" />
            <span className="truncate">{linked?.title ?? 'channel'}</span>
            {linked && <span className="shrink-0 text-code-xs text-muted-foreground">· {linked.memberCount}</span>}
          </button>
          <Button size="sm" variant="ghost" className="h-6 shrink-0 px-1.5 text-code-xs" disabled={binding} onClick={() => onBind(null)}>Unlink</Button>
        </li>,
        ...(channels && !linked ? [<li key="gone" className="px-1.5 text-code-xs text-warning">This channel may have been removed.</li>] : []),
      ]
    : []

  return (
    <>
      <HubWindow
        icon={MessagesSquare}
        title="Conversation"
        empty="Not threaded to a channel yet — create one for this goal’s crew, or link an existing channel."
        cta={
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="outline" onClick={() => setMode('create')}>Create channel</Button>
            <Button size="sm" variant="ghost" onClick={() => setMode('link')}>Link existing</Button>
          </div>
        }
      >
        {bound}
      </HubWindow>
      {mode === 'create' && (
        <CreateGroupDialog
          agents={agents ?? []}
          creating={createGroup.isPending}
          defaultMemberIds={[]}
          onClose={() => setMode(null)}
          onCreate={(input) =>
            createGroup.mutate(input, {
              onSuccess: (channel) => { setMode(null); onBind(channel.id); toast.success('Channel created', { description: channel.title }) },
              onError: (err) => toast.error('Could not create the channel', { description: extractApiErrorMessage(err) }),
            })}
        />
      )}
      {mode === 'link' && (
        <LinkChannelDialog
          channels={(channels ?? []).filter((c) => c.kind !== 'dm' && c.id !== channelId)}
          onClose={() => setMode(null)}
          onPick={(id) => { setMode(null); onBind(id) }}
        />
      )}
    </>
  )
}

// The "link existing" picker — a searchable list of the workspace's channels (DMs + the already-linked
// one excluded by the caller). Picking one binds it to the goal.
function LinkChannelDialog({ channels, onClose, onPick }: { channels: ChannelSummary[]; onClose: () => void; onPick: (channelId: string) => void }) {
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const filtered = needle ? channels.filter((c) => c.title.toLowerCase().includes(needle)) : channels
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Link a channel</DialogTitle>
          <DialogDescription>Thread an existing channel to this goal — its discussion surfaces in the Conversation window.</DialogDescription>
        </DialogHeader>
        <Input autoFocus aria-label="Search channels" placeholder="Search channels…" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="max-h-64 divide-y overflow-y-auto rounded-md border border-border">
          {filtered.length === 0 ? (
            <p className="p-3 text-sm text-muted-foreground">No channels match.</p>
          ) : filtered.map((c) => (
            <button key={c.id} type="button" onClick={() => onPick(c.id)} className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent">
              <Icon icon={c.private ? Lock : Hash} size="xs" className="shrink-0 text-muted-foreground" />
              <span className="truncate">{c.title}</span>
              <span className="ml-auto shrink-0 text-code-xs text-muted-foreground">{c.memberCount}</span>
            </button>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  )
}

function SubGoalRow({ wsId, goal }: { wsId: string; goal: Goal }) {
  const meta = statusMeta(goal.status)
  return (
    <li>
      <Link to={`/workspaces/${wsId}/goals/${goal.id}`}>
        <Card className={cn('transition-colors hover:bg-muted/30', !meta.open && 'opacity-80')}>
          <CardContent className="flex items-center justify-between gap-2 p-3">
            <span className="min-w-0 flex-1 truncate text-sm font-medium">{goal.title}</span>
            <Badge variant={meta.badge} className="shrink-0">{meta.label}</Badge>
          </CardContent>
        </Card>
      </Link>
    </li>
  )
}
