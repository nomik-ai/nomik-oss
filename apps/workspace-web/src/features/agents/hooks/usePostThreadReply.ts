import { useMutation, useQueryClient } from '@tanstack/react-query'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { type ChatMessage } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'

interface ReplyVars {
  content: string
  clientId: string
  broadcast?: boolean
}

/**
 * Optimistic in-thread reply: shows the operator's bubble immediately (pending), reconciled by
 * clientId when the server message returns. Same pattern as usePostMessage; `broadcast` also
 * surfaces the reply in the channel (Slack "Also send to #channel").
 *
 * Thread cache is ChatMessage[] — system rows never reach a thread (the runtime-api emits them on
 * the channel transcript only; useThread also filters defensively).
 */
export function usePostThreadReply(channelId: string, rootId: string) {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const key = messagingKeys.thread(workspaceId ?? '', channelId, rootId)
  return useMutation({
    mutationFn: ({ content, clientId, broadcast }: ReplyVars) =>
      agentMessagingApi.postThreadReply(channelId, rootId, content, clientId, broadcast),
    onMutate: ({ content, clientId }) => {
      const temp: ChatMessage = {
        kind: 'chat', id: clientId, clientId, channelId, from: getOperatorId(),
        mentions: [], content, timestamp: new Date().toISOString(), threadRootId: rootId, pending: true,
      }
      qc.setQueryData<ChatMessage[]>(key, (old) => [...(old ?? []), temp])
      return { clientId }
    },
    onSuccess: ({ message }, _vars, ctx) => {
      qc.setQueryData<ChatMessage[]>(key, (old) => {
        const list = old ?? []
        const idx = list.findIndex((m) => m.clientId === ctx?.clientId || m.id === ctx?.clientId)
        if (idx !== -1) { const next = list.slice(); next[idx] = message; return next }
        if (list.some((m) => m.id === message.id)) return list
        return [...list, message]
      })
    },
    onError: (_e, _vars, ctx) => {
      qc.setQueryData<ChatMessage[]>(key, (old) => (old ?? []).filter((m) => m.clientId !== ctx?.clientId))
    },
  })
}
