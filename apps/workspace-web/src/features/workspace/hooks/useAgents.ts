import { useQuery } from '@tanstack/react-query'
import { useFsProvider } from '@/shared/lib/fs-provider'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'

// The agent ids browsable under the `agent` scope — for the explorer scope switcher. Cached a while;
// the live watch feed keeps listings fresh, and new agents are rare.
//
// 🚨 workspaceId is load-bearing in the queryKey. provider.id is the static
// 'sandbox' literal, so without it the cache key is shared across EVERY
// workspace — switching workspaces showed the previous one's agents (other
// workspaces' Oracles appearing as stale "idle" entries) until the 30s staleTime
// elapsed. The fetch itself is workspace-scoped (withAuth stamps X-Workspace-Id);
// this scopes the CACHE to match.
export function useAgents() {
  const provider = useFsProvider()
  const workspaceId = useActiveWorkspaceId() ?? undefined
  return useQuery({
    queryKey: ['fs', provider.id, 'agents', workspaceId],
    queryFn: () => provider.listAgents!(),
    enabled: !!provider.listAgents && !!workspaceId,
    staleTime: 30000,
  })
}
