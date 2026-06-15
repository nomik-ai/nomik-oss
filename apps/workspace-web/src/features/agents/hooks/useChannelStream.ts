import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { wsUrl } from '@/shared/lib/ws'
import { useReconnectingWebSocket } from '@/shared/hooks/useReconnectingWebSocket'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'
import { bumpThreadSummary, mergeChatMessage, mergeSystemMessage } from '../lib/channelMerge'
import type { ChannelMessage } from '../types'

/**
 * Live channel transcript. The channel socket carries roots, broadcast refs AND thread replies; this
 * hook routes each frame by shape: a thread reply goes into the messagingKeys.thread cache and bumps
 * the root's reply summary in the channel cache (so the "N replies" footer updates with the panel
 * closed); a broadcast reply ALSO surfaces in the channel; everything else appends to the channel cache.
 * Socket lifecycle/reconnect lives in `useReconnectingWebSocket`; this hook owns only the cache-merge.
 */
export function useChannelStream(channelId: string | null) {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()

  const onFrame = useCallback(
    (frame: unknown) => {
      if (!channelId || !workspaceId) return
      const f = frame as { type?: string; message?: ChannelMessage }
      if (f.type !== 'message' || !f.message) return
      const message = f.message
      const channelKey = messagingKeys.channelMessages(workspaceId, channelId)

      if (message.kind === 'system') {
        qc.setQueryData<ChannelMessage[]>(channelKey, (old) => mergeSystemMessage(old ?? [], message))
        return
      }

      const mergeInto = (key: readonly unknown[]) =>
        qc.setQueryData<ChannelMessage[]>(key, (old) => mergeChatMessage(old ?? [], message))

      const rootId = message.threadRootId
      if (rootId && rootId !== message.id) {
        const threadKey = messagingKeys.thread(workspaceId, channelId, rootId)
        const isDup = (qc.getQueryData<ChannelMessage[]>(threadKey) ?? []).some((m) => m.id === message.id)
        mergeInto(threadKey)
        if (!isDup) {
          qc.setQueryData<ChannelMessage[]>(channelKey, (old) =>
            old ? bumpThreadSummary(old, rootId, { from: message.from, timestamp: message.timestamp }) : old,
          )
        }
        if (message.broadcast) mergeInto(channelKey)
        return
      }

      mergeInto(channelKey)
    },
    [qc, channelId, workspaceId]
  )

  return useReconnectingWebSocket(
    channelId ? wsUrl(`/api/sandbox/channels/${encodeURIComponent(channelId)}/stream`) : null,
    onFrame
  )
}
