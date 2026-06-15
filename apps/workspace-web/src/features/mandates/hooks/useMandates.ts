import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { mandatesClient } from '../api/mandatesClient'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'
import type { SignMandateRequest } from '../types'

// Loads the workspace's signed mandates + exposes sign/revoke mutations. Mirrors
// useAgents (React Query, workspace-keyed cache so a workspace switch can't read
// another workspace's mandates).
export function useMandates() {
  const queryClient = useQueryClient()
  const { currentWorkspace } = useWorkspaceStore()
  const workspaceId = currentWorkspace?.id

  const { data: mandates = [], isLoading, error, refetch } = useQuery({
    queryKey: ['mandates', workspaceId],
    queryFn: () => mandatesClient.list(workspaceId as string),
    enabled: !!workspaceId,
  })

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ['mandates', workspaceId] })

  const sign = useMutation({
    mutationFn: (body: SignMandateRequest) => mandatesClient.sign(workspaceId as string, body),
    onSuccess: invalidate,
  })
  const revoke = useMutation({
    mutationFn: (mandateId: string) => mandatesClient.revoke(workspaceId as string, mandateId),
    onSuccess: invalidate,
  })

  return {
    mandates,
    isLoading,
    error,
    refetch,
    workspaceId,
    sign: sign.mutateAsync,
    isSigning: sign.isPending,
    signError: sign.error,
    revoke: revoke.mutateAsync,
    isRevoking: revoke.isPending,
  }
}

// Lazy spend-ledger fetch for ONE mandate — runs only when `enabled` (the operator
// expanded the row), so the list view stays cheap. Workspace-keyed cache.
export function useMandateDebits(mandateId: string, enabled: boolean) {
  const { currentWorkspace } = useWorkspaceStore()
  const workspaceId = currentWorkspace?.id
  const result = useQuery({
    queryKey: ['mandate-debits', workspaceId, mandateId],
    queryFn: () => mandatesClient.debits(workspaceId as string, mandateId),
    enabled: !!workspaceId && !!mandateId && enabled,
  })
  return result
}
