import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { workflowsApi } from '../api/workflowsApi'
import type { CreateRunBody, RunStatus } from '../api/types'

export function useWorkflowRuns(
  workspaceId: string | null,
  opts?: { workflowId?: string; status?: RunStatus; limit?: number },
) {
  return useQuery({
    queryKey: ['workflowRuns', workspaceId, opts?.workflowId ?? null, opts?.status ?? null, opts?.limit ?? 50],
    queryFn: () => workflowsApi.listRuns(workspaceId!, opts),
    enabled: Boolean(workspaceId),
    // Run history refreshes more eagerly than the workflow list — a manual
    // trigger lands a new run within ~200ms and the user expects to see it.
    staleTime: 5_000,
    refetchInterval: 10_000,
  })
}

export function useCreateRun(workspaceId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (body: CreateRunBody) => workflowsApi.createRun(workspaceId!, body),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['workflowRuns', workspaceId] })
    },
  })
}

export function useCancelRun(workspaceId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (runId: string) => workflowsApi.cancelRun(workspaceId!, runId),
    onSuccess: (_data, runId) => {
      void qc.invalidateQueries({ queryKey: ['workflowRuns', workspaceId] })
      void qc.invalidateQueries({ queryKey: ['workflowRun', workspaceId, runId] })
    },
  })
}

export function useResumeRun(workspaceId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (runId: string) => workflowsApi.resumeRun(workspaceId!, runId),
    onSuccess: (_data, runId) => {
      void qc.invalidateQueries({ queryKey: ['workflowRuns', workspaceId] })
      void qc.invalidateQueries({ queryKey: ['workflowRun', workspaceId, runId] })
    },
  })
}

export function useReplayFromStep(workspaceId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ runId, stepId }: { runId: string; stepId: string }) =>
      workflowsApi.replayFromStep(workspaceId!, runId, stepId),
    onSuccess: () => {
      // The new run shows in the run history immediately; the source run's
      // state is unchanged, so only the runs-list cache needs invalidating.
      void qc.invalidateQueries({ queryKey: ['workflowRuns', workspaceId] })
    },
  })
}
