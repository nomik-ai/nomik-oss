import { useState } from 'react'
import { ChevronDown, ChevronRight, History } from 'lucide-react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { Badge, Button, Card, Spinner, Icon } from '@nomik/ui'
import type { StepRunRow, StepRunStatus } from '../api/types'
import { useReplayFromStep } from '../hooks/useWorkflowRuns'
import { STEP_KIND_META } from './WorkflowDagEditor/stepIconography'

interface Props {
  step: StepRunRow
  /** When set, the card surfaces a "Replay from here" button that dispatches
   *  a new run anchored at this step. Omitted in contexts where replay
   *  doesn't apply (e.g. read-only audit views). */
  workspaceId?: string
}

const STATUS_VARIANT: Record<StepRunStatus, 'default' | 'secondary' | 'destructive' | 'outline'> = {
  running: 'default',
  success: 'outline',
  failed: 'destructive',
  skipped: 'secondary',
  gated: 'secondary',
}

export function StepRunCard({ step, workspaceId }: Props) {
  const [expanded, setExpanded] = useState(false)
  const meta = STEP_KIND_META[step.kind as keyof typeof STEP_KIND_META]
  const IconCmp = meta?.icon ?? null
  const navigate = useNavigate()
  const replay = useReplayFromStep(workspaceId ?? null)
  const handleReplay = () => {
    if (!workspaceId) return
    replay.mutate(
      { runId: step.runId, stepId: step.stepId },
      {
        onSuccess: ({ runId: newRunId }) => {
          toast.success(`Replay dispatched → run ${newRunId.slice(0, 8)}…`)
          navigate(`/workspaces/${workspaceId}/workflow-runs/${newRunId}`)
        },
      },
    )
  }

  return (
    <Card padding="none" className="overflow-hidden">
      <Button
        variant="ghost"
        className="flex h-auto w-full items-center justify-start gap-3 px-4 py-3 text-left"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="text-muted-foreground">
          {expanded ? <Icon icon={ChevronDown} /> : <Icon icon={ChevronRight} />}
        </span>
        {IconCmp ? <IconCmp className="h-4 w-4 shrink-0" style={{ color: meta?.accent }} /> : null}
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm font-medium">{step.stepId}</span>
          <span className="truncate text-code-xs text-muted-foreground">
            {step.kind}{step.attempt > 1 ? ` · attempt ${step.attempt}` : ''}
            {step.completedAt ? ` · ${durationLabel(step.startedAt, step.completedAt)}` : ''}
          </span>
        </span>
        <Badge variant={STATUS_VARIANT[step.status]}>{step.status}</Badge>
      </Button>
      {expanded ? (
        <div className="border-t border-border bg-background/50 px-4 py-3 text-xs">
          {step.error ? (
            <Section label="Error">
              <pre className="whitespace-pre-wrap break-words text-destructive">{step.error.message}</pre>
            </Section>
          ) : null}
          <Section label="Inputs">
            <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-code-xs text-muted-foreground">
              {jsonOrDash(step.inputs)}
            </pre>
          </Section>
          <Section label="Output">
            <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-code-xs text-muted-foreground">
              {jsonOrDash(step.output)}
            </pre>
          </Section>
          {workspaceId ? (
            <div className="mt-3 flex items-center justify-between">
              <p className="text-muted-foreground">
                Replay dispatches a NEW run anchored at this step (v1 walks
                the workflow from start — output reuse pending runner work).
              </p>
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={replay.isPending}
                onClick={handleReplay}
              >
                {replay.isPending ? <Spinner size="sm" /> : <Icon icon={History} size="sm" />}
                Replay from here
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </Card>
  )
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="not-last:mb-3">
      <div className="mb-1 text-label-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {label}
      </div>
      {children}
    </div>
  )
}

function jsonOrDash(value: unknown): string {
  if (value === null || value === undefined) return '—'
  try { return JSON.stringify(value, null, 2) }
  catch { return String(value) }
}

function durationLabel(start: string, end: string | null): string {
  if (!end) return ''
  try {
    const ms = new Date(end).getTime() - new Date(start).getTime()
    if (ms < 1000) return `${ms}ms`
    if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
    return `${Math.round(ms / 60_000)}m`
  } catch { return '' }
}
