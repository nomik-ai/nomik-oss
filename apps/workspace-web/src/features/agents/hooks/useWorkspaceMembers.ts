import { useQuery } from '@tanstack/react-query'
import { memberContextApi, type MemberRow } from '@/features/member-context/api/memberContextApi'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'

// Human members of the active workspace. The DM panel lists OTHER operators (peers) from here so an
// operator can open a 1:1 with a teammate. Agents (and their DMs) come from useAgents/useChannels;
// this is the human side. workspaceId is load-bearing in the queryKey (mirrors useAgents) so the
// cache doesn't bleed members across workspaces.
export function useWorkspaceMembers() {
  const workspaceId = useActiveWorkspaceId() ?? undefined
  return useQuery({
    queryKey: ['workspace-members', workspaceId],
    queryFn: (): Promise<MemberRow[]> => memberContextApi.listMembers(workspaceId as string),
    enabled: !!workspaceId,
    staleTime: 30000,
  })
}
