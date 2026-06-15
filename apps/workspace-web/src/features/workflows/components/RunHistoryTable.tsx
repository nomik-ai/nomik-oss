import { Link } from 'react-router'
import { History } from 'lucide-react'
import type { RunRow, RunStatus } from '../api/types'
import { Badge, Card, EmptyState } from '@nomik/ui'

interface Props {
  workspaceId: string
  runs: RunRow[]
}

const STATUS_VARIANT: Record<RunStatus, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  pending: 'secondary',
  running: 'default',
  success: 'outline',
  failed: 'destructive',
  gated: 'secondary',
  timed_out: 'destructive',
  budget_exceeded: 'destructive',
  cancelled: 'outline',
  waiting: 'secondary',
}

// "Compact list" — we use a styled grid rather than reaching for a generic
// table primitive, since this view stays one-row-per-run and aligns nicely
// at the column level for run id, status, started, duration, cost.
export function RunHistoryTable({ workspaceId, runs }: Props) {
  if (runs.length === 0) {
    return (
      <EmptyState
        icon={History}
        title="No runs yet"
        description="Trigger a manual run from the gallery, or wait for a connector / schedule trigger to fire."
      />
    )
  }

  return (
    <Card className="overflow-hidden">
      <div className="grid grid-cols-[1fr_8rem_8rem_8rem_8rem] gap-2 border-b border-border px-4 py-2 text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <div>Run</div>
        <div>Status</div>
        <div>Started</div>
        <div>Duration</div>
        <div className="text-right">Cost</div>
      </div>
      <ul className="divide-y divide-border">
        {runs.map((run) => (
          <li key={run.id}>
            <Link
              to={`/workspaces/${workspaceId}/workflow-runs/${run.id}`}
              className="grid grid-cols-[1fr_8rem_8rem_8rem_8rem] items-center gap-2 px-4 py-3 text-sm transition-colors hover:bg-accent/40"
            >
              <div className="min-w-0">
                <div className="truncate font-mono text-xs text-foreground">{run.id}</div>
                <div className="truncate text-code-xs text-muted-foreground">{run.triggerSource}</div>
              </div>
              <div>
                <Badge variant={STATUS_VARIANT[run.status]}>{run.status}</Badge>
              </div>
              <div className="text-xs text-muted-foreground">
                {timeAgo(run.startedAt)}
              </div>
              <div className="text-xs text-muted-foreground">
                {durationLabel(run.startedAt, run.completedAt)}
              </div>
              <div className="text-right text-xs tabular-nums text-muted-foreground">
                {formatCost(run.costUsdCents)}
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </Card>
  )
}

function timeAgo(ts: string): string {
  try {
    const ms = Date.now() - new Date(ts).getTime()
    if (ms < 0) return 'just now'
    if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`
    if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`
    if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`
    return `${Math.round(ms / 86_400_000)}d ago`
  } catch { return '—' }
}

function durationLabel(start: string, end: string | null): string {
  if (!end) return '—'
  try {
    const ms = new Date(end).getTime() - new Date(start).getTime()
    if (ms < 0) return '—'
    if (ms < 1000) return `${ms}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
    return `${Math.round(ms / 60_000)}m`
  } catch { return '—' }
}

function formatCost(cents: number): string {
  if (cents === 0) return '$0.00'
  if (cents < 1) return `<$0.01`
  return `$${(cents / 100).toFixed(2)}`
}
