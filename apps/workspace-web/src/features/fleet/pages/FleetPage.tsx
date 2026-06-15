import { useMemo } from 'react'
import { Link, useParams, useSearchParams } from 'react-router'
import { Users } from 'lucide-react'
import {
  Badge,
  Button,
  Card,
  CardContent,
  cn,
  EmptyState,
  ErrorState,
  LoadingState,
  PageHeader,
  StatCard,
  StatusChip,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TooltipHint,
  type StatusKind,
} from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useAgents } from '@/features/agents/manage/hooks/useAgents'
import { useMembersQuery } from '@/features/members/hooks/useMembers'
import { useGoals } from '@/features/goals/hooks/useGoals'
import { useTemplates } from '@/features/templates/hooks/useTemplates'
import { useCostRollup } from '@/features/cost/hooks/useCostRollup'
import { useBoardTasks } from '@/features/board/hooks/useBoardTasks'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { formatUsd } from '@/features/cost/lib/costFormat'
import { useFormatters } from '@/shared/intl'
import { buildFleet, groupFleetIntoSections, activeTaskByOwner, costByAgent, agentStatusTone, type FleetRow } from '../lib/fleetRoster'

// next-UX frame 32 (fleet) — the unified roster. Humans + agents in one table with a 4-metric
// header row. doing-now is derived from board ownership; cost-today from cost_rollup (both poll,
// so the roster is near-real-time); no assignment table — all read-join. Pure composition over buildFleet().
const todayISO = () => new Date().toISOString().slice(0, 10)

const STATUS_CHIP: Record<ReturnType<typeof agentStatusTone>, StatusKind | null> = {
  active: 'working',
  idle: 'resting',
  off: 'offline',
  none: null,
}

// Derive initials for the avatar monogram (up to 2 chars, from name words).
// Null-safe: a fleet row can carry an unresolved (undefined) name — fall back to
// a placeholder glyph rather than crashing on `.trim()`.
function initials(name: string | null | undefined): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) return '·'
  const parts = trimmed.split(/\s+/)
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase()
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase()
}

export function FleetPage() {
  const { wsId = '' } = useParams()
  const locale = useFormatters().ctx.locale
  const [searchParams] = useSearchParams()
  const { agents, isLoading: agentsLoading, isPlaceholderData: agentsPending, error: agentsError, refetch: refetchAgents } = useAgents()
  const { data: members } = useMembersQuery(wsId)
  const { data: cost } = useCostRollup(wsId, { groupBy: 'agent', from: todayISO() })
  const { data: tasks } = useBoardTasks(wsId)
  const { data: goals } = useGoals(wsId)
  const goalTitle = useMemo(() => new Map((goals ?? []).map((g) => [g.id, g.title])), [goals])
  // next-UX P4 (frame 08) — squad labels resolve from the template catalog (squadId === template id).
  const { data: squadTemplates } = useTemplates({ kind: 'squad' })
  const squadName = useMemo(() => new Map((squadTemplates ?? []).map((t) => [t.id, t.name])), [squadTemplates])

  const allRows = useMemo(
    () => buildFleet(agents ?? [], members ?? [], costByAgent(cost?.rows ?? []), activeTaskByOwner(tasks ?? [])),
    [agents, members, cost, tasks],
  )
  // Deep-linked from a Goal HUB Crew window (?goal=) → scope the roster to whoever is actively working a
  // task on that goal (row.goalId is the agent's current task's goal). A banner + "Show all" clears it.
  const goalParam = searchParams.get('goal')
  const fleet = useMemo(() => (goalParam ? allRows.filter((r) => r.goalId === goalParam) : allRows), [allRows, goalParam])
  // external-brain agents (engine='external' → BYO); agents list carries `engine`.
  const externalIds = useMemo(() => new Set((agents ?? []).filter((a) => a.engine === 'external').map((a) => a.id)), [agents])

  // Group into squad / other-agents / people sections; one squad section per template.
  const sections = useMemo(
    () => groupFleetIntoSections(fleet, (id) => squadName.get(id) ?? `Squad ${id.slice(0, 8)}`),
    [fleet, squadName],
  )

  // 4-metric summary (frame 32 header grid): humans · agents · external/BYO · working now.
  const agentCount = fleet.filter((r) => r.kind === 'agent').length
  const humanCount = fleet.length - agentCount
  const externalCount = externalIds.size
  // "working now" = agents whose status tone maps to 'active' (status='active') or humans doing something.
  const workingNow = fleet.filter((r) =>
    r.kind === 'agent' ? agentStatusTone(r.status) === 'active' : r.doingNow !== null,
  ).length

  return (
    <WorkspaceShell subpath="fleet">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader
            icon={Users}
            title="Fleet"
            description="Everyone on the job — humans and agents, one roster. Who's doing what, and what it's costing today."
          />

          {/* #6 — deep-linked from a Goal HUB Crew window: the roster is scoped to this goal's active crew. */}
          {goalParam && (
            <div className="mt-4 flex items-center gap-2 rounded-md border border-border bg-card/40 px-3 py-2">
              <span className="text-sm text-muted-foreground">
                Crew on <span className="font-medium text-foreground">{goalTitle.get(goalParam) ?? 'this goal'}</span> — active now
              </span>
              <Button asChild size="sm" variant="ghost" className="ml-auto">
                <Link to={`/workspaces/${wsId}/fleet`}>Show all</Link>
              </Button>
            </div>
          )}

          {agentsLoading && fleet.length === 0 ? (
            <LoadingState label="Loading fleet..." block className="py-16" />
          ) : agentsError && fleet.length === 0 ? (
            // The roster spine (agents) failed to load — don't render "No one on the fleet yet",
            // which reads as an authoritative empty roster when it's really a fetch error.
            <ErrorState
              title="Couldn’t load the fleet"
              message={extractApiErrorMessage(agentsError)}
              onRetry={() => void refetchAgents()}
              className="mt-6"
            />
          ) : fleet.length === 0 ? (
            <EmptyState
              icon={Users}
              title={goalParam ? 'No one on this goal right now' : 'No one on the fleet yet'}
              description={goalParam ? 'No agent is actively working a task on this goal.' : 'Add an agent or invite a teammate.'}
              className="mt-6"
            />
          ) : (
            <div className={cn(scopePendingClass(agentsPending))} aria-busy={agentsPending}>
              {/* frame 32 — 4-metric header grid: humans · agents · external/BYO · working now */}
              <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
                <StatCard label="Humans" value={humanCount} />
                <StatCard label="Agents" value={agentCount} />
                <StatCard label="External / BYO" value={externalCount} />
                <StatCard label="Working now" value={workingNow} />
              </div>

              {/* frame 32 — unified table: Name / Kind / Status / Doing now / Goal / Today.
                  Humans and agents in one table, separated by section-divider rows per squad.
                  Status is never color-alone — StatusChip (dot + label) per a11y rule. */}
              <div className="mt-6 space-y-6">
                {sections.map((s) => {
                  const spend = s.rows.reduce((sum, r) => sum + r.costToday, 0)
                  return (
                    <section key={s.key}>
                      <div className="mb-2 flex items-center gap-2 px-1">
                        <h2 className="text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">{s.label}</h2>
                        <span className="text-code-xs text-muted-foreground">{s.rows.length}</span>
                        {s.kind === 'squad' && spend > 0 && (
                          <span className="ml-auto text-code-xs tabular-nums text-muted-foreground">{formatUsd(spend, locale)} today</span>
                        )}
                      </div>
                      <Card>
                        <CardContent className="p-0">
                          <Table size="sm" resizable storageKey="colw:fleet-roster">
                            <TableHeader>
                              <TableRow>
                                <TableHead className="w-[200px]">Name</TableHead>
                                <TableHead className="w-[120px]">Kind</TableHead>
                                <TableHead className="w-[120px]">Status</TableHead>
                                <TableHead>Doing now</TableHead>
                                <TableHead className="w-[150px]">Goal</TableHead>
                                <TableHead className="w-[90px] text-right">Today</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {s.rows.map((r) => (
                                <FleetTableRow
                                  key={`${r.kind}:${r.id}`}
                                  row={r}
                                  wsId={wsId}
                                  goalTitle={goalTitle}
                                  external={externalIds.has(r.id)}
                                  locale={locale}
                                />
                              ))}
                            </TableBody>
                          </Table>
                        </CardContent>
                      </Card>
                    </section>
                  )
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

function FleetTableRow({
  row,
  wsId,
  goalTitle,
  external,
  locale,
}: {
  row: FleetRow
  wsId: string
  goalTitle: Map<string, string>
  external?: boolean
  locale: string
}) {
  const goal = row.goalId ? goalTitle.get(row.goalId) : null
  const chipStatus = row.kind === 'agent' ? STATUS_CHIP[agentStatusTone(row.status)] : null

  // Agent row links to manage/agents/:id (the existing AgentDetail page).
  // Human rows have no detail page — Name cell renders plain text.
  const nameCell =
    row.kind === 'agent' ? (
      <Link
        to={`/workspaces/${wsId}/manage/agents/${row.id}`}
        className="flex items-center gap-2 font-medium hover:text-primary hover:underline"
      >
        <AgentMonogram name={row.name} />
        <span className="truncate">{row.name ?? 'Unknown'}</span>
      </Link>
    ) : (
      <span className="flex items-center gap-2 font-medium">
        <HumanMonogram name={row.name} />
        <span className="truncate">{row.name ?? 'Unknown'}</span>
      </span>
    )

  // Kind column: agent shows role badge (+ BYO if external); human shows "human" badge.
  const kindCell =
    row.kind === 'agent' ? (
      <span className="flex flex-wrap items-center gap-1">
        {row.role && (
          <Badge variant="outline" className="shrink-0 capitalize text-code-xs">
            {row.role}
          </Badge>
        )}
        {external && (
          <TooltipHint label="Brain runs on a connected external endpoint">
            <Badge variant="outline" className="shrink-0 text-code-xs" aria-label="Brain runs on a connected external endpoint">
              BYO
            </Badge>
          </TooltipHint>
        )}
      </span>
    ) : (
      <Badge variant="outline" className="text-code-xs">
        human
      </Badge>
    )

  return (
    <TableRow clickable={row.kind === 'agent'}>
      <TableCell className="py-2.5">{nameCell}</TableCell>
      <TableCell className="py-2.5">{kindCell}</TableCell>
      <TableCell className="py-2.5">
        {chipStatus ? (
          <StatusChip status={chipStatus} />
        ) : (
          // Human rows: derive presence from doingNow (no runtime status field).
          row.kind === 'human' && row.doingNow ? (
            <StatusChip status="ok" label="active" />
          ) : (
            <span className="text-code-xs text-muted-foreground/50">—</span>
          )
        )}
      </TableCell>
      <TableCell className="py-2.5 max-w-[240px]">
        {row.doingNow ? (
          <span className="truncate text-code-xs text-muted-foreground block" title={row.doingNow}>
            {row.doingNow}
          </span>
        ) : (
          <span className="text-code-xs text-muted-foreground/40">
            {row.kind === 'agent' ? 'Idle' : '—'}
          </span>
        )}
      </TableCell>
      <TableCell className="py-2.5 max-w-[150px]">
        {goal && row.goalId ? (
          <Link
            to={`/workspaces/${wsId}/goals/${row.goalId}`}
            className="truncate text-code-xs text-primary hover:underline block"
            title={goal}
          >
            {goal}
          </Link>
        ) : (
          <span className="text-code-xs text-muted-foreground/40">—</span>
        )}
      </TableCell>
      <TableCell className="py-2.5 text-right" numeric>
        {row.kind === 'agent' ? (
          <span className="text-sm font-semibold tabular-nums">{formatUsd(row.costToday, locale)}</span>
        ) : (
          <span className="text-sm text-muted-foreground/50">—</span>
        )}
      </TableCell>
    </TableRow>
  )
}

// Round avatar for agents (brand-tinted bg, square-ish feel per spec §4).
function AgentMonogram({ name }: { name: string | null | undefined }) {
  return (
    <span
      aria-hidden
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-brand/15 text-code-xs font-semibold text-brand ring-1 ring-brand/30"
    >
      {initials(name)}
    </span>
  )
}

// Neutral avatar for humans (muted bg, no brand tint — matches spec §4 asymmetry).
function HumanMonogram({ name }: { name: string | null | undefined }) {
  return (
    <span
      aria-hidden
      className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-code-xs font-semibold text-muted-foreground"
    >
      {initials(name)}
    </span>
  )
}
