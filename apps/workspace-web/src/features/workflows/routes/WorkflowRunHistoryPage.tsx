import { Link, useParams } from 'react-router'

import { toast } from 'sonner'
import { Button, LoadingState, StateBanner } from '@nomik/ui'
import { extractApiErrorMessage } from '@/shared/api/extractError'
import { WorkspaceShell } from '@/features/workspaces/components/WorkspaceShell'
import { useWorkflow } from '../hooks/useWorkflow'
import { useCreateRun, useWorkflowRuns } from '../hooks/useWorkflowRuns'
import { RunHistoryTable } from '../components/RunHistoryTable'

export function WorkflowRunHistoryPage() {
  const { wsId = '', workflowId = '' } = useParams()
  const { data: detail } = useWorkflow(wsId, workflowId)
  const { data: runs, isLoading, isError, error, refetch } = useWorkflowRuns(wsId, { workflowId })
  const createRun = useCreateRun(wsId)

  if (!wsId) return null

  const handleRun = () => {
    createRun.mutate(
      { workflowId },
      { onSuccess: ({ runId }) => toast.success(`Run started: ${runId.slice(0, 8)}…`) },
    )
  }

  return (
    <WorkspaceShell subpath="workflows">
      <div className="overflow-y-auto">
        <div className="w-full px-4 py-8 sm:px-6">
      <div className="mb-6 flex items-end justify-between gap-4">
        <div className="min-w-0 flex-1">
          <h2 className="text-xl font-semibold tracking-tight truncate">
            {detail?.workflow?.name ?? workflowId} · Runs
          </h2>
          <p className="text-sm text-muted-foreground">
            Recent invocations. Click a run to watch the timeline.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to={`/workspaces/${wsId}/workflows/${workflowId}/edit`}>Edit</Link>
          </Button>
          <Button size="sm" onClick={handleRun} disabled={createRun.isPending}>
            {createRun.isPending ? 'Starting…' : 'Run now'}
          </Button>
        </div>
      </div>

      {isLoading ? (
        <LoadingState block label="Loading runs…" className="py-16" />
      ) : isError ? (
        <StateBanner tone="error" title="Couldn't load run history" body={extractApiErrorMessage(error)} action={{ label: 'Retry', onClick: refetch }} />
      ) : (
        <RunHistoryTable workspaceId={wsId} runs={runs ?? []} />
      )}
        </div>
      </div>
    </WorkspaceShell>
  )
}

export default WorkflowRunHistoryPage
