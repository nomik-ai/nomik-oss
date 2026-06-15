import { useQuery } from '@tanstack/react-query'
import { workflowsApi } from '../api/workflowsApi'
import type { RunStatus } from '../api/types'

// A run in one of these states will never transition again. Once terminal, the
// live machinery (run poll, step poll, WS event stream) MUST stop — otherwise
// the run-detail page hammers /run + /steps every few seconds forever and keeps
// a WS open that can only ever read "Reconnecting…", spamming the console with
// failed reconnects every time a backend momentarily blips.
export const TERMINAL_RUN_STATUS: ReadonlySet<RunStatus> = new Set<RunStatus>([
  'success', 'failed', 'cancelled', 'timed_out', 'budget_exceeded',
])

export function isTerminalRunStatus(status: RunStatus | null | undefined): boolean {
  return status != null && TERMINAL_RUN_STATUS.has(status)
}

export function useWorkflowRun(workspaceId: string | null, runId: string | null) {
  return useQuery({
    queryKey: ['workflowRun', workspaceId, runId],
    queryFn: () => workflowsApi.getRun(workspaceId!, runId!),
    enabled: Boolean(workspaceId && runId),
    // Live updates land via the WS stream + invalidations below; this poll is
    // the safety net for clients that lost the WS. Stop once terminal — a
    // finished run can't change, so returning false halts the timer.
    refetchInterval: (query) => (isTerminalRunStatus(query.state.data?.status) ? false : 5_000),
  })
}

// `live` is false once the run reaches a terminal state: fetch the final steps
// once, then stop the 3s poll. Callers pass `!isTerminalRunStatus(run.status)`.
export function useWorkflowRunSteps(workspaceId: string | null, runId: string | null, live = true) {
  return useQuery({
    queryKey: ['workflowRunSteps', workspaceId, runId],
    queryFn: () => workflowsApi.listSteps(workspaceId!, runId!),
    enabled: Boolean(workspaceId && runId),
    refetchInterval: live ? 3_000 : false,
  })
}
