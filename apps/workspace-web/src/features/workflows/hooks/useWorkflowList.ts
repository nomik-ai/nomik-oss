import { useQuery } from '@tanstack/react-query'
import { workflowsApi } from '../api/workflowsApi'

export function useWorkflowList(workspaceId: string | null, opts?: { includeArchived?: boolean }) {
  return useQuery({
    queryKey: ['workflows', workspaceId, opts?.includeArchived ?? false],
    queryFn: () => workflowsApi.listWorkflows(workspaceId!, opts),
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  })
}
