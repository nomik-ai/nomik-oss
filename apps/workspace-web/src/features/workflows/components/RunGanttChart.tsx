import { useMemo } from 'react'
import { Card } from '@nomik/ui'
import { useFormatters } from '@/shared/intl'
import type { StepRunRow, StepRunStatus } from '../api/types'
import { STEP_KIND_META } from './WorkflowDagEditor/stepIconography'
import type { StepKind } from '../api/types'

interface Props {
  steps: StepRunRow[]
  /** Run start anchor; if absent we fall back to the earliest step start.
   *  Used so the leftmost bar isn't always pinned at x=0 (which would hide
   *  startup latency between run.startedAt and the first step.startedAt). */
  runStart?: string | null
  runEnd?: string | null
}

// Token-driven (matches StepNode.tsx pattern post-lint pass).
const STATUS_FILL: Record<StepRunStatus, string> = {
  running: 'bg-warning/85',
  success: 'bg-success/85',
  failed: 'bg-destructive/85',
  skipped: 'bg-muted',
  gated: 'bg-info/85',
}

// Gantt-style horizontal timing chart. One row per step; bars positioned
// proportionally between the run's start and either its end (terminal) or
// the latest step end (still running). Color reflects status. Idle gaps
// between steps are visible — useful for spotting wait/approval costs.
export function RunGanttChart({ steps, runStart, runEnd }: Props) {
  const fmt = useFormatters()
  const { rows, totalMs, anchorMs } = useMemo(() => computeRows(steps, runStart, runEnd), [steps, runStart, runEnd])

  if (rows.length === 0) {
    return null
  }

  return (
    <Card>
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">Timing</div>
        <div className="text-code-xs tabular-nums text-muted-foreground">{formatMs(totalMs)} total</div>
      </div>
      <ul className="divide-y divide-border">
        {rows.map((row) => {
          const meta = STEP_KIND_META[row.kind as StepKind]
          const IconCmp = meta?.icon
          return (
            <li key={row.id} className="grid grid-cols-[10rem_1fr_4rem] items-center gap-3 px-3 py-2 text-xs">
              <div className="flex min-w-0 items-center gap-2 truncate">
                {IconCmp ? <IconCmp className="h-3.5 w-3.5 shrink-0" style={{ color: meta.accent }} /> : null}
                <span className="truncate font-medium">{row.stepId}</span>
              </div>
              <div className="relative h-4 overflow-hidden rounded-sm bg-muted/40">
                <div
                  className={`absolute top-0 h-full ${STATUS_FILL[row.status]}`}
                  style={{
                    left: `${(row.offsetMs / totalMs) * 100}%`,
                    // Min width 2px so even a 0ms step shows up.
                    width: `max(2px, ${(row.durationMs / totalMs) * 100}%)`,
                  }}
                  title={`${row.stepId}: ${formatMs(row.durationMs)} (status ${row.status})`}
                />
              </div>
              <div className="text-right tabular-nums text-muted-foreground">{formatMs(row.durationMs)}</div>
            </li>
          )
        })}
      </ul>
      {anchorMs > 0 ? (
        <div className="border-t border-border px-3 py-1.5 text-label-xs text-muted-foreground">
          0ms = run start ({fmt.instant(runStart!, { hour: '2-digit', minute: '2-digit', second: '2-digit' })})
        </div>
      ) : null}
    </Card>
  )
}

interface ComputedRow {
  id: string
  stepId: string
  kind: string
  status: StepRunStatus
  offsetMs: number
  durationMs: number
}

function computeRows(
  steps: StepRunRow[],
  runStart: string | null | undefined,
  runEnd: string | null | undefined,
): { rows: ComputedRow[]; totalMs: number; anchorMs: number } {
  if (steps.length === 0) return { rows: [], totalMs: 0, anchorMs: 0 }
  const startAnchor = runStart ? new Date(runStart).getTime() : Math.min(...steps.map((s) => parseTs(s.startedAt)))
  const now = Date.now()
  const endAnchor = runEnd
    ? new Date(runEnd).getTime()
    : Math.max(
        now,
        ...steps.map((s) => (s.completedAt ? parseTs(s.completedAt) : parseTs(s.startedAt))),
      )
  const totalMs = Math.max(1, endAnchor - startAnchor)
  const rows: ComputedRow[] = steps.map((s) => {
    const start = parseTs(s.startedAt)
    const end = s.completedAt ? parseTs(s.completedAt) : now
    return {
      id: s.id,
      stepId: s.stepId,
      kind: s.kind,
      status: s.status,
      offsetMs: Math.max(0, start - startAnchor),
      durationMs: Math.max(0, end - start),
    }
  })
  return { rows, totalMs, anchorMs: startAnchor }
}

function parseTs(ts: string): number {
  try { return new Date(ts).getTime() } catch { return Date.now() }
}

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`
  return `${(ms / 3_600_000).toFixed(1)}h`
}
