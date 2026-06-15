import { useQuery } from '@tanstack/react-query'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { reachApi } from '../api/reachApi'

// next-UX P4 (frame 14) — the agent reach matrix. wsId is the active workspace (the agent's
// workspace in the dashboard context). `enabled` gates on the Reach tab being open so it's not
// fetched until looked at.
export function useAgentReach(agentId: string, enabled: boolean) {
  const workspaceId = useActiveWorkspaceId() ?? undefined
  return useQuery({
    queryKey: ['agent-reach', workspaceId, agentId] as const,
    queryFn: () => reachApi.get(workspaceId as string, agentId),
    enabled: enabled && !!workspaceId && !!agentId,
    staleTime: 30_000,
  })
}
