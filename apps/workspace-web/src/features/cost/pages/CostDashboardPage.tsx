import { useState } from 'react'
import { useParams, Link } from 'react-router'
import { DollarSign, ArrowDownToLine, ArrowUpFromLine, Repeat, Bot, Cpu, CalendarDays, Target, Gauge, Radio, DatabaseZap, type LucideIcon } from 'lucide-react'
import { Button, Card, CardContent, EmptyState, Icon, LoadingState, PageHeader, ProgressMeter, Spinner, StateBanner, StatusChip, cn, type StatusKind } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { scopePendingClass } from '@/shared/lib/scopeTransition'
import { useAgentLabel } from '@/features/knowledge/hooks/useAgentLabel'
import { useGoals } from '@/features/goals/hooks/useGoals'
import { budgetView } from '@/features/goals/lib/goalBudget'
import { useFormatters } from '@/shared/intl'
import { useCostRollup } from '../hooks/useCostRollup'
import { useCostStream } from '../hooks/useCostStream'
import { useCostCaps } from '../hooks/useCostCaps'
import { summarizeRollup, formatUsd, formatTokens, formatDayKey, cacheHitRate, formatPct } from '../lib/costFormat'
import type { CapState, CapWindowSnapshot, RollupGroupBy } from '../api/types'

// next-UX P3 (M3), frame f16 — the workspace cost dashboard, LIVE. The SSE stream
// (/api/usage/stream) pushes each billed turn + cap evaluation as it lands — the tiles refresh
// instantly and the cap gauges move in real time; the 60s rollup poll is just the safety net.
// Totals up top; cap gauges always present (empty state when no caps set); a real-time turn
// stream table; agent + model breakdowns side-by-side (frame f16 annotations 2+3); day/goal
// behind the existing toggle.
// Cap state → the @nomik/ui StatusChip vocabulary. 'hard' (over the enforcement cap) maps to the
// `money` kind — the spec's consequential-spend magenta (Lane C ask C1; the design-system signal
// for "this is a money consequence", not a generic destructive-red).
const CAP_CHIP: Record<CapState, StatusKind> = {
  ok: 'ok', soft: 'warning', hard: 'money',
}
const CAP_WINDOW_LABEL: Record<CapWindowSnapshot['window'], string> = {
  day: 'Today', month: 'This month', lifetime: 'Lifetime',
}
// next-UX frame 45 — "by goal · vs budget" is a FIRST-CLASS, always-visible panel (the spec puts it
// in the permanent bottom row, not behind a toggle). Only the Day breakdown stays optional.
const EXTRA_GROUPS: Array<{ key: RollupGroupBy; label: string; icon: LucideIcon }> = [
  { key: 'day', label: 'Day', icon: CalendarDays },
]

/** Relative time-ago label: "now", "5s", "2m", "1h" — calm and compact. */
function timeAgo(isoTs: string): string {
  const diffMs = Date.now() - new Date(isoTs).getTime()
  if (diffMs < 5_000) return 'now'
  if (diffMs < 60_000) return `${Math.round(diffMs / 1000)}s`
  if (diffMs < 3_600_000) return `${Math.round(diffMs / 60_000)}m`
  return `${Math.round(diffMs / 3_600_000)}h`
}

export function CostDashboardPage() {
  const { wsId = '' } = useParams()
  const fmt = useFormatters()
  const locale = fmt.ctx.locale
  const [extraGroup, setExtraGroup] = useState<RollupGroupBy | null>(null)
  // The two fixed breakdowns (agent + model) always need their own rollup queries.
  const { data: agentData, isLoading: agentLoading, isPlaceholderData: scopePending } = useCostRollup(wsId, { groupBy: 'agent' })
  const { data: modelData, isLoading: modelLoading } = useCostRollup(wsId, { groupBy: 'model' })
  // frame 45 — goal spend-vs-budget is always on (a first-class panel, not a toggle view).
  const { data: goalData, isLoading: goalLoading } = useCostRollup(wsId, { groupBy: 'goal' })
  // The extra-view query (day | goal) only fires when the toggle is active.
  const { data: extraData, isLoading: extraLoading, isError: extraIsError, error: extraError, refetch: extraRefetch } = useCostRollup(
    wsId,
    { groupBy: extraGroup ?? 'day' },
  )
  // Live leg — each billed turn ticks here + invalidates rollup queries; caps move in real time.
  const { recentTurns, isFetching: streamFetching, capWindows } = useCostStreamWithFetching(wsId)
  const { data: capsSnapshot } = useCostCaps(wsId)
  const caps = capWindows ?? capsSnapshot ?? []
  // Goal titles resolve goal-id keys → names (only consulted when grouping by goal).
  const { data: goals } = useGoals(wsId)
  const goalTitle = new Map((goals ?? []).map((g) => [g.id, g.title]))
  const goalCharter = new Map((goals ?? []).map((g) => [g.id, g.charter]))
  const resolveAgentLabel = useAgentLabel()

  const makeLabelFor = (groupBy: RollupGroupBy) => (key: string): string | undefined => {
    if (key === 'none') return groupBy === 'goal' ? 'No goal' : 'Unattributed'
    if (groupBy === 'goal') return goalTitle.get(key) ?? `Goal ${key.slice(0, 8)}`
    if (groupBy === 'day') return formatDayKey(key, locale)
    if (groupBy === 'agent') return resolveAgentLabel(key) ?? `Agent ${key.slice(0, 8)}`
    return key
  }

  const agentBars = summarizeRollup(agentData?.rows ?? [], agentData?.totals?.costUsd ?? 0, makeLabelFor('agent'))
  const modelBars = summarizeRollup(modelData?.rows ?? [], modelData?.totals?.costUsd ?? 0, makeLabelFor('model'))
  const goalBars = summarizeRollup(goalData?.rows ?? [], goalData?.totals?.costUsd ?? 0, makeLabelFor('goal'))
  const extraBars = extraGroup
    ? summarizeRollup(extraData?.rows ?? [], extraData?.totals?.costUsd ?? 0, makeLabelFor(extraGroup))
    : []
  const totals = agentData?.totals

  // Overall loading = both fixed breakdowns loading (used only for the KPI tiles)
  const isLoading = agentLoading && modelLoading

  const manageCapsPath = `/workspaces/${wsId}/manage/autonomy`

  return (
    <WorkspaceShell subpath="cost">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          <PageHeader
            icon={DollarSign}
            title="Cost"
            description="What your crew is spending — live. Pre-aggregated by agent, model, day, or goal."
          />

          {/* KPI tiles (frame f16, annotation 1). Cache-hit % is the highest-leverage cost lever
              (cache reads bill ~90% below fresh input) — surfaced as a first-class tile. */}
          <div className={cn('mt-6 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5', scopePendingClass(scopePending))} aria-busy={scopePending}>
            <Stat icon={DollarSign} label="Spend" value={formatUsd(totals?.costUsd ?? 0, locale)} loading={isLoading} />
            <Stat icon={ArrowDownToLine} label="Tokens in" value={formatTokens(totals?.tokensIn ?? 0)} loading={isLoading} />
            <Stat icon={ArrowUpFromLine} label="Tokens out" value={formatTokens(totals?.tokensOut ?? 0)} loading={isLoading} />
            <Stat icon={DatabaseZap} label="Cache hit" value={formatPct(totals ? cacheHitRate(totals) : null)} loading={isLoading} />
            <Stat icon={Repeat} label="Turns" value={String(totals?.rowCount ?? 0)} loading={isLoading} />
          </div>

          {/* Cap gauges — ALWAYS rendered (frame f16, annotation 4).
              When no caps are set, show an inline empty state with a CTA to configure them. */}
          <div className="mt-2">
            {caps.length > 0 ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                {caps.map((c) => (
                  <CapGauge key={c.window} cap={c} locale={locale} />
                ))}
              </div>
            ) : (
              <Card>
                <CardContent className="flex items-center justify-between gap-4 p-3">
                  <div className="flex items-center gap-2">
                    <Icon icon={Gauge} size="xs" className="text-muted-foreground" />
                    <span className="text-sm text-muted-foreground">No spend caps set</span>
                  </div>
                  <Button size="sm" variant="outline" asChild>
                    <Link to={manageCapsPath}>Configure caps in Manage › Autonomy</Link>
                  </Button>
                </CardContent>
              </Card>
            )}
          </div>

          {/* Live turn-stream table (frame f16, annotation 2) — one row per recent turn.
              Mono for machine values (model · tokens · cost) per §5 glass-box doctrine. */}
          <LiveTurnTable turns={recentTurns} resolveAgentLabel={resolveAgentLabel} isFetching={streamFetching} locale={locale} />

          {/* Fixed side-by-side breakdowns: agent + model (frame f16, annotation 3).
              Day/goal views are optional extras behind the toggle below. */}
          <div className={cn('mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2', scopePendingClass(scopePending))} aria-busy={scopePending}>
            <BreakdownPanel
              title="By agent · today"
              icon={Bot}
              bars={agentBars}
              loading={agentLoading}
              locale={locale}
            />
            <BreakdownPanel
              title="By model"
              icon={Cpu}
              bars={modelBars}
              loading={modelLoading}
              locale={locale}
            />
          </div>

          {/* By goal · vs budget — ALWAYS visible (frame 45 §4). Each goal's spend against the
              budget set on its charter, money-toned when over. */}
          <GoalBudgetPanel bars={goalBars} charterOf={(k) => goalCharter.get(k)} loading={goalLoading} locale={locale} />

          {/* Extra breakdown toggle (day) */}
          <div className="mt-4 flex items-center gap-2">
            {EXTRA_GROUPS.map((g) => (
              <Button
                key={g.key}
                size="sm"
                variant={extraGroup === g.key ? 'default' : 'outline'}
                onClick={() => setExtraGroup((prev) => (prev === g.key ? null : g.key))}
              >
                <Icon icon={g.icon} size="xs" className="mr-1.5" /> {g.label}
              </Button>
            ))}
          </div>

          {extraGroup && (
            <Card className="mt-3">
              <CardContent className="p-0">
                {extraLoading ? (
                  <LoadingState block label={`Loading ${extraGroup} breakdown…`} className="py-10" />
                ) : extraIsError ? (
                  <StateBanner
                    tone="error"
                    title="Couldn't load breakdown"
                    body={extractApiErrorMessage(extraError)}
                    action={{ label: 'Retry', onClick: extraRefetch }}
                    className="m-4"
                  />
                ) : extraBars.length === 0 ? (
                  <EmptyState
                    icon={extraGroup === 'goal' ? Target : CalendarDays}
                    title="No spend yet"
                    description="Billed agent turns show here as they run."
                    className="py-8"
                  />
                ) : (
                  <ul className="divide-y divide-border">
                    {extraBars.map((b) => (
                      <li key={b.key} className="relative px-4 py-3">
                        <div
                          className="absolute inset-y-0 left-0 bg-primary/5"
                          style={{ width: `${Math.round(b.pct * 100)}%` }}
                          aria-hidden
                        />
                        <div className="relative flex items-center justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{b.label}</p>
                            <p className="text-code-xs text-muted-foreground">
                              {formatTokens(b.tokensIn + b.tokensOut)} tokens · {b.rowCount} turn{b.rowCount === 1 ? '' : 's'}
                            </p>
                          </div>
                          <div className="shrink-0 text-right">
                            <p className="text-sm font-semibold tabular-nums">{formatUsd(b.costUsd, locale)}</p>
                            <p className="text-code-xs text-muted-foreground tabular-nums">{Math.round(b.pct * 100)}%</p>
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

// ── useCostStream wrapper that also surfaces the rollup isFetching flag ───────
// The live stream doesn't expose isFetching natively; we approximate it via the
// agent rollup query which is invalidated on every turn event.
function useCostStreamWithFetching(wsId: string) {
  const { recentTurns, capWindows } = useCostStream(wsId)
  const { isFetching } = useCostRollup(wsId, { groupBy: 'agent' })
  return { recentTurns, capWindows, isFetching }
}

// ── Live turn-stream table (frame f16 §2) ────────────────────────────────────
interface LiveTurnTableProps {
  turns: ReturnType<typeof useCostStream>['recentTurns']
  resolveAgentLabel: (id: string) => string | null | undefined
  isFetching?: boolean
  locale: string
}

function LiveTurnTable({ turns, resolveAgentLabel, isFetching, locale }: LiveTurnTableProps) {
  if (turns.length === 0 && !isFetching) return null
  return (
    <Card className="mt-4">
      <CardContent className="p-0">
        <div className="flex items-center justify-between border-b border-border px-4 py-2">
          <div className="flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
            <Icon icon={Radio} size="xs" className="text-success" />
            Live cost stream — one row per turn
          </div>
          {isFetching && <Spinner size="sm" />}
        </div>
        {turns.length === 0 ? (
          <p className="px-4 py-3 text-code-xs text-muted-foreground">Waiting for turns…</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-code-xs">
              <thead>
                <tr className="border-b border-border text-left text-label-xs uppercase tracking-wider text-muted-foreground">
                  <th className="px-4 py-2 font-normal">Age</th>
                  <th className="px-4 py-2 font-normal">Agent</th>
                  <th className="px-4 py-2 font-normal">Model</th>
                  <th className="px-4 py-2 font-normal tabular-nums">Tokens</th>
                  <th className="px-4 py-2 font-normal tabular-nums">Cached</th>
                  <th className="px-4 py-2 font-normal tabular-nums">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {turns.map((t) => (
                  <tr key={`${t.ts}-${t.agentId}`} className="hover:bg-muted/30">
                    <td className="px-4 py-2 font-mono text-muted-foreground">{timeAgo(t.ts)}</td>
                    <td className="px-4 py-2">
                      <span className="font-medium">{resolveAgentLabel(t.agentId) ?? `Agent ${t.agentId.slice(0, 6)}`}</span>
                    </td>
                    <td className="px-4 py-2 font-mono text-muted-foreground">{t.model}</td>
                    <td className="px-4 py-2 font-mono tabular-nums text-foreground">
                      {formatTokens(t.tokensIn + t.tokensOut)}
                    </td>
                    <td className="px-4 py-2 font-mono tabular-nums text-muted-foreground">
                      {t.tokensCacheRead > 0 ? formatTokens(t.tokensCacheRead) : '—'}
                    </td>
                    <td className="px-4 py-2 font-mono font-semibold tabular-nums">
                      {formatUsd(t.costUsd, locale)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// ── Breakdown panel (agent or model bars) ─────────────────────────────────────
interface BreakdownPanelProps {
  title: string
  icon: LucideIcon
  bars: ReturnType<typeof summarizeRollup>
  loading?: boolean
  locale: string
}

function BreakdownPanel({ title, icon, bars, loading, locale }: BreakdownPanelProps) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className="mb-3 flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
          <Icon icon={icon} size="xs" /> {title}
        </div>
        {loading ? (
          <LoadingState block label="Loading…" className="py-6" />
        ) : bars.length === 0 ? (
          <p className="py-4 text-center text-code-xs text-muted-foreground">No spend yet</p>
        ) : (
          <ul className="space-y-2">
            {bars.map((b) => (
              <li key={b.key} className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm">{b.label}</span>
                <div className="relative h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-primary/60"
                    style={{ width: `${Math.round(b.pct * 100)}%` }}
                    aria-hidden
                  />
                </div>
                <span className="w-16 text-right font-mono text-code-xs tabular-nums text-foreground">
                  {formatUsd(b.costUsd, locale)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

// ── By goal · vs budget (frame 45 §4 — always-on panel) ──────────────────────
function GoalBudgetPanel({
  bars, charterOf, loading, locale,
}: {
  bars: ReturnType<typeof summarizeRollup>
  charterOf: (key: string) => Parameters<typeof budgetView>[0]
  loading?: boolean
  locale: string
}) {
  return (
    <Card className="mt-4">
      <CardContent className="p-3">
        <div className="mb-3 flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
          <Icon icon={Target} size="xs" /> By goal · vs budget
        </div>
        {loading ? (
          <LoadingState block label="Loading…" className="py-6" />
        ) : bars.length === 0 ? (
          <p className="py-4 text-center text-code-xs text-muted-foreground">No goal-attributed spend yet</p>
        ) : (
          <ul className="space-y-2">
            {bars.map((b) => {
              const budget = budgetView(charterOf(b.key), Math.round(b.costUsd * 100))
              const hasBudget = budget && budget.budgetUsd !== null
              const pct = hasBudget ? Math.round((budget.ratio ?? 0) * 100) : Math.round(b.pct * 100)
              const barTone = budget?.tone === 'over' ? 'bg-destructive' : budget?.tone === 'warning' ? 'bg-warning' : 'bg-primary/60'
              const txtTone = budget?.tone === 'over' ? 'text-destructive' : budget?.tone === 'warning' ? 'text-warning' : 'text-muted-foreground'
              return (
                <li key={b.key} className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm">{b.label}</span>
                  <div className="relative h-1.5 w-24 overflow-hidden rounded-full bg-muted">
                    <div className={cn('absolute inset-y-0 left-0 rounded-full', barTone)} style={{ width: `${Math.min(100, pct)}%` }} aria-hidden />
                  </div>
                  <span className="w-28 text-right font-mono text-code-xs tabular-nums text-foreground">
                    {formatUsd(b.costUsd, locale)}
                    {hasBudget && (
                      <span className={cn('ml-1', txtTone)}>/ ${budget.budgetUsd!.toLocaleString(locale)}</span>
                    )}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </CardContent>
    </Card>
  )
}

// ── Cap gauge ─────────────────────────────────────────────────────────────────
const CAP_METER_TONE: Record<CapState, 'ok' | 'warning' | 'over'> = {
  ok: 'ok', soft: 'warning', hard: 'over',
}

// One cap window's gauge — spend vs limit with the soft-threshold notch and the
// ok|soft|hard state badge (the same classification the enforcement gate applies).
function CapGauge({ cap, locale }: { cap: CapWindowSnapshot; locale: string }) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
            <Icon icon={Gauge} size="xs" /> {CAP_WINDOW_LABEL[cap.window]} cap
          </div>
          <StatusChip status={CAP_CHIP[cap.state]} label={cap.state === 'hard' ? 'over cap' : cap.state === 'soft' ? 'soft cap' : 'within cap'} />
        </div>
        <p className="mt-1 text-sm font-semibold tabular-nums">
          {formatUsd(cap.actualUsd, locale)} <span className="font-normal text-muted-foreground">/ {formatUsd(cap.limitUsd, locale)}</span>
        </p>
        <ProgressMeter
          label={`Spend vs ${CAP_WINDOW_LABEL[cap.window].toLowerCase()} cap`}
          value={Math.min(cap.actualUsd, cap.limitUsd)}
          max={cap.limitUsd}
          tone={CAP_METER_TONE[cap.state]}
          valueText={`${formatUsd(cap.actualUsd, locale)} of ${formatUsd(cap.limitUsd, locale)} · ${Math.min(100, Math.round(cap.percentage))}%`}
          threshold={(cap.limitUsd * Math.min(100, cap.softPct)) / 100}
          size="sm"
          className="mt-2"
        />
      </CardContent>
    </Card>
  )
}

// ── Stat tile ─────────────────────────────────────────────────────────────────
function Stat({
  icon, label, value, loading,
}: { icon: LucideIcon; label: string; value: string; loading?: boolean }) {
  return (
    <Card>
      <CardContent className="p-3">
        <div className="flex items-center gap-1.5 text-label-xs uppercase tracking-wider text-muted-foreground">
          <Icon icon={icon} size="xs" /> {label}
        </div>
        <p className={cn('mt-1 text-lg font-semibold tabular-nums', loading && 'text-muted-foreground')}>
          {loading ? '—' : value}
        </p>
      </CardContent>
    </Card>
  )
}
