import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { agentApi } from '../api/agentApi'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import type { UpdateAgentRequest } from '@/shared/types/agent'

// Agents are workspace-scoped in agents-api (listInWorkspace, RLS on req.ctx.workspaceId).
// The X-Workspace-Id header carries the scope; the queryKey must mirror it so a workspace
// switch doesn't read another workspace's cache.
export const useAgents = () => {
  const queryClient = useQueryClient()
  // workspace-web's useWorkspaceStore adapter exposes only the active workspace
  // (no roster array — console-web had `workspaces`). Inside any workspace-scoped
  // route a current workspace is always present, so derive hasWorkspaces from it.
  const { currentWorkspace } = useWorkspaceStore()
  const hasWorkspaces = !!currentWorkspace
  const workspaceId = currentWorkspace?.id

  const { data: agents = [], isLoading, error, isPlaceholderData, refetch } = useQuery({
    queryKey: ['agents', workspaceId],
    queryFn: agentApi.getAll,
    enabled: !!workspaceId,
  })

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['agents', workspaceId] })

  // silentError: the create form renders its own tailored toast (plan-limit /
  // model-tier / generic) in useAgentForm.onError, so suppress the global
  // mutation toast here to avoid a double notification.
  const createAgent = useMutation({ mutationFn: agentApi.create, onSuccess: invalidate, meta: { silentError: true } })
  const updateAgent = useMutation({
    mutationFn: ({ id, ...data }: { id: string } & UpdateAgentRequest) => agentApi.update(id, data),
    onSuccess: invalidate,
  })
  const deleteAgent = useMutation({ mutationFn: agentApi.delete, onSuccess: invalidate })
  const startAgent = useMutation({ mutationFn: agentApi.start, onSuccess: invalidate })
  const stopAgent = useMutation({ mutationFn: agentApi.stop, onSuccess: invalidate })
  // Pause/Wake are pure runtime state (worker standby ↔ awake); they don't change agent metadata,
  // so they don't invalidate the agents list. The fleet/roster reflects standby on its own poll.
  const pauseAgent = useMutation({ mutationFn: agentApi.pause })
  const wakeAgent = useMutation({ mutationFn: agentApi.wake })

  return {
    agents,
    isLoading,
    isPlaceholderData,
    error,
    refetch,
    createAgent: createAgent.mutate,
    updateAgent: updateAgent.mutate,
    deleteAgent: deleteAgent.mutate,
    startAgent: startAgent.mutate,
    stopAgent: stopAgent.mutate,
    pauseAgent: pauseAgent.mutate,
    wakeAgent: wakeAgent.mutate,
    isCreating: createAgent.isPending,
    isUpdating: updateAgent.isPending,
    isDeleting: deleteAgent.isPending,
    isStarting: startAgent.isPending,
    isStopping: stopAgent.isPending,
    isPausing: pauseAgent.isPending,
    isWaking: wakeAgent.isPending,
    hasWorkspaces,
  }
}

export const useAgent = (id: string) =>
  useQuery({
    queryKey: ['agents', id],
    queryFn: () => agentApi.getById(id),
    enabled: !!id,
  })
