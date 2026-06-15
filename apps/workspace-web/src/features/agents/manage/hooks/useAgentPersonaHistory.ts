import { useQuery } from '@tanstack/react-query'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { personaHistoryApi } from '../api/personaHistoryApi'

// next-UX P4 (gap 3.2) — the agent's persona version history. wsId is the active workspace (the
// agent's workspace in the dashboard context). `enabled` gates on the History tab being open so it's
// not fetched until looked at (mirrors useAgentReach).
export function useAgentPersonaHistory(agentId: string, enabled: boolean) {
  const workspaceId = useActiveWorkspaceId() ?? undefined
  return useQuery({
    queryKey: ['agent-persona-history', workspaceId, agentId] as const,
    queryFn: () => personaHistoryApi.get(workspaceId as string, agentId),
    enabled: enabled && !!workspaceId && !!agentId,
    staleTime: 15_000,
  })
}
