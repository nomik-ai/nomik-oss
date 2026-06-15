import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { workflowsApi } from '../api/workflowsApi'
import type { WorkflowSpec } from '../api/types'

export function useWorkflow(workspaceId: string | null, workflowId: string | null) {
  return useQuery({
    queryKey: ['workflows', workspaceId, 'detail', workflowId],
    queryFn: () => workflowsApi.getWorkflow(workspaceId!, workflowId!),
    enabled: Boolean(workspaceId && workflowId),
    staleTime: 10_000,
  })
}

export function useCreateWorkflow(workspaceId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (spec: WorkflowSpec) => workflowsApi.createWorkflow(workspaceId!, spec),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['workflows', workspaceId] })
    },
  })
}

export function useUpdateWorkflow(workspaceId: string | null, workflowId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (spec: WorkflowSpec) => workflowsApi.updateWorkflow(workspaceId!, workflowId!, spec),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['workflows', workspaceId] })
      void qc.invalidateQueries({ queryKey: ['workflows', workspaceId, 'detail', workflowId] })
    },
  })
}

export function useArchiveWorkflow(workspaceId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (workflowId: string) => workflowsApi.archiveWorkflow(workspaceId!, workflowId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['workflows', workspaceId] })
    },
  })
}
