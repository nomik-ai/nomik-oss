import { useInfiniteQuery } from '@tanstack/react-query'
import { reviewLogClient } from '../api/reviewLogClient'
import { useWorkspaceStore } from '@/features/workspaces/stores/workspaceStore'

// Loads the workspace's review-tier data-access trail, keyset-paginated. Workspace-
// keyed cache so a workspace switch can't read another workspace's records. The
// flattened `reviews` + `fetchNextPage`/`hasNextPage` drive the "Load more" tail.
export function useReviewLog() {
  const { currentWorkspace } = useWorkspaceStore()
  const workspaceId = currentWorkspace?.id
  const q = useInfiniteQuery({
    queryKey: ['review-log', workspaceId],
    queryFn: ({ pageParam }) => reviewLogClient.list(workspaceId as string, { cursor: pageParam }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: !!workspaceId,
  })
  const reviews = q.data?.pages.flatMap((p) => p.reviews) ?? []
  return {
    reviews,
    isLoading: q.isLoading,
    error: q.error,
    refetch: q.refetch,
    fetchNextPage: q.fetchNextPage,
    hasNextPage: q.hasNextPage,
    isFetchingNextPage: q.isFetchingNextPage,
  }
}
