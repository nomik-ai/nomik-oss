import { Link, useParams } from 'react-router'
import { toast } from 'sonner'
import { XCircle } from 'lucide-react'
import { Badge, Button, Callout, LoadingState, Icon } from '@nomik/ui'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useWorkflowRun, useWorkflowRunSteps, isTerminalRunStatus } from '../hooks/useWorkflowRun'
import { useCancelRun, useResumeRun } from '../hooks/useWorkflowRuns'
import { RunDagView } from '../components/RunDagView'
import { RunGanttChart } from '../components/RunGanttChart'
import { RunCostBreakdown } from '../components/RunCostBreakdown'
import { ApprovalHero } from '../components/ApprovalHero'
import { RunDetailTimeline } from '../components/RunDetailTimeline'
import type { RunStatus } from '../api/types'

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

export function WorkflowRunDetailPage() {
  const { wsId = '', runId = '' } = useParams()
  const { data: run, isLoading } = useWorkflowRun(wsId, runId)
  // Once the run is terminal, stop all live machinery (run/step polls + WS
  // stream). `run` is undefined on first load → treated as live until known.
  const live = !isTerminalRunStatus(run?.status)
  const { data: stepRuns } = useWorkflowRunSteps(wsId, runId, live)
  const cancelRun = useCancelRun(wsId)
  const resumeRun = useResumeRun(wsId)

  if (!wsId) return null

  if (isLoading || !run) {
    return (
      <WorkspaceShell subpath="workflows">
        <LoadingState block label="Loading run…" className="py-16" />
      </WorkspaceShell>
    )
  }

  const terminal = !live
  const handleResume = () =>
    resumeRun.mutate(run.id, { onSuccess: () => toast.success('Resumed') })

  return (
    <WorkspaceShell subpath="workflows">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
          {/* Header row — workflow + run id + status + actions. Cancel + Resume
              are duplicated in the ApprovalHero (when gated) so the user can
              act from the top-bar OR from the in-flow approval card. */}
          <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-xl font-semibold tracking-tight">
                Run <span className="font-mono text-base">{run.id.slice(0, 8)}…</span>
              </h2>
              <p className="text-sm text-muted-foreground">
                Workflow{' '}
                <Link
                  to={`/workspaces/${wsId}/workflows/${run.workflowId}/edit`}
                  className="font-mono underline-offset-2 hover:underline"
                >
                  {run.workflowId}
                </Link>
                {' '}· v{run.version} · started by {run.triggerSource}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Badge variant={STATUS_VARIANT[run.status]}>{run.status}</Badge>
              {!terminal && run.status !== 'gated' ? (
                <Button
                  size="sm"
                  variant="destructive"
                  className="gap-1.5"
                  onClick={() =>
                    cancelRun.mutate(run.id, { onSuccess: () => toast.success('Cancelled') })
                  }
                  disabled={cancelRun.isPending}
                >
                  <Icon icon={XCircle} />
                  Cancel
                </Button>
              ) : null}
            </div>
          </div>

          {/* Approval card — only when gated. Hero-level because if a run is
              gated and the operator can't see WHY immediately, the rest of
              this page is noise. */}
          {run.status === 'gated' ? (
            <div className="mb-6">
              <ApprovalHero run={run} onResume={handleResume} resuming={resumeRun.isPending} />
            </div>
          ) : null}

          {/* Error band — failed / timed_out / budget_exceeded all surface
              an error message; show it inline, not stuffed at the bottom. */}
          {run.error ? (
            <Callout variant="destructive" size="lg" className="mb-6">
              <div className="font-medium">Error{run.error.step_id ? ` (step ${run.error.step_id})` : ''}</div>
              <div className="mt-1 font-mono text-xs">{run.error.message}</div>
            </Callout>
          ) : null}

          {/* Hero grid — live DAG (2 cols) + side rail (cost + summary).
              On narrow viewports collapses to single column. */}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1fr_18rem]">
            <div className="space-y-4 min-w-0">
              <RunDagView workspaceId={wsId} runId={runId} workflowId={run.workflowId} live={live} />
              {stepRuns && stepRuns.length > 0 ? (
                <RunGanttChart steps={stepRuns} runStart={run.startedAt} runEnd={run.completedAt} />
              ) : null}
            </div>
            <div className="space-y-4">
              {stepRuns ? (
                <RunCostBreakdown steps={stepRuns} totalUsdCents={run.costUsdCents} />
              ) : null}
            </div>
          </div>

          {/* Step list with expandable input/output — the detail layer the
              hero summarizes. */}
          <div className="mt-8">
            <h3 className="mb-3 text-code-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Step runs
            </h3>
            <RunDetailTimeline workspaceId={wsId} runId={runId} live={live} />
          </div>
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default WorkflowRunDetailPage
