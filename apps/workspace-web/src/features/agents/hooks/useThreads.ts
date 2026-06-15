import { useQuery } from '@tanstack/react-query'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'

// The cross-channel "Threads" inbox feed — drives the aggregate "Threads" row badge + the Threads
// view. The badge is now LIVE: useChannelListRealtime bumps a followed thread's replyCount from the
// firehose `message` event (which stamps threadRootId), so unread reflects instantly with no fetch.
// This poll is now just a slow backstop that reconciles counts + surfaces brand-new threads for the
// Threads view (a not-yet-followed thread contributes 0 to the badge, so 60s lag there is invisible).
export function useThreads(enabled = true) {
  // Workspace-scoped + persisted (PERSIST_KEYS): the workspace id must be in the key or a switch
  // keeps showing the prior workspace's threads (and survives a reload via the persisted cache).
  const workspaceId = useActiveWorkspaceId()
  return useQuery({
    queryKey: messagingKeys.threadInbox(workspaceId ?? ''),
    queryFn: () => agentMessagingApi.listThreads(),
    enabled: enabled && !!workspaceId,
    refetchInterval: 60000,
  })
}
