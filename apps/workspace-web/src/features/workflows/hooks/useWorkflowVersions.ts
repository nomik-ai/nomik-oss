import { useQuery } from '@tanstack/react-query'
import { workflowsApi } from '../api/workflowsApi'

export function useWorkflowVersions(workspaceId: string | null, workflowId: string | null) {
  return useQuery({
    queryKey: ['workflowVersions', workspaceId, workflowId],
    queryFn: () => workflowsApi.listVersions(workspaceId!, workflowId!),
    enabled: Boolean(workspaceId && workflowId),
    // Version rows are append-only — a long stale window is correct.
    staleTime: 60_000,
  })
}
