import { useCallback, useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'
import type { ChatMessage } from '../types'

/**
 * A Slack thread: the root message + its replies. The replies live in the messagingKeys.thread
 * query cache, which the live channel socket (useChannelStream) appends into — so a thread the
 * operator is viewing streams in real time off the same socket (no second WS). This hook seeds the
 * cache from GET /threads/:rootId, exposes the root, and pages older replies.
 *
 * Threads only carry chat — system rows (member/title/policy/archive) ride the channel stream and
 * never become thread roots or replies. The runtime-api filters them out, but we filter again here
 * as a defense (and to keep TS narrow without per-render guards inside consumers).
 */
export function useThread(channelId: string | null, rootId: string | null) {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const [root, setRoot] = useState<ChatMessage | null>(null)
  const cursorRef = useRef<number | null | undefined>(undefined)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const loadingRef = useRef(false)

  const query = useQuery({
    queryKey: workspaceId && channelId && rootId ? messagingKeys.thread(workspaceId, channelId, rootId) : ['thread', 'none'],
    queryFn: async () => {
      const res = await agentMessagingApi.getThread(channelId as string, rootId as string, { limit: 100 })
      setRoot(res.root && res.root.kind !== 'system' ? res.root : null)
      cursorRef.current = res.nextCursor
      return res.messages.filter((m): m is ChatMessage => m.kind !== 'system')
    },
    enabled: !!workspaceId && !!channelId && !!rootId,
    // WS is the live path; this is a slow safety-net resync.
    refetchInterval: 30000,
  })

  // Reset paging when the open thread changes.
  useEffect(() => {
    cursorRef.current = undefined
    loadingRef.current = false
    setLoadingOlder(false)
  }, [channelId, rootId])

  const loadOlder = useCallback(async () => {
    if (!workspaceId || !channelId || !rootId || loadingRef.current) return
    const cursor = cursorRef.current
    if (cursor == null) return // newest page not loaded yet, or reached the beginning
    loadingRef.current = true
    setLoadingOlder(true)
    try {
      const { messages, nextCursor } = await agentMessagingApi.getThread(channelId, rootId, { before: cursor, limit: 100 })
      qc.setQueryData<ChatMessage[]>(messagingKeys.thread(workspaceId, channelId, rootId), (old) => {
        const list = old ?? []
        const have = new Set(list.map((m) => m.id))
        const older = messages
          .filter((m): m is ChatMessage => m.kind !== 'system')
          .filter((m) => !have.has(m.id))
        return older.length ? [...older, ...list] : list
      })
      cursorRef.current = nextCursor
    } catch {
      /* transient — leave cursor for retry */
    } finally {
      loadingRef.current = false
      setLoadingOlder(false)
    }
  }, [workspaceId, channelId, rootId, qc])

  // `settled` = this thread's own data is loaded (gates the divider landing + hide). Keyed on
  // `!isLoading`, NOT `!isFetching`: a background refetch must not hide the already-loaded replies on
  // revisit (the "full reload on switch" feel) — the cached replies stay on screen, refetch in place.
  return { root, replies: query.data ?? [], isLoading: query.isLoading, settled: !query.isLoading, loadOlder, loadingOlder, hasMore: cursorRef.current != null }
}
