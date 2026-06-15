import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useSandboxEventSocket } from './useSandboxEventSocket'
import { useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'
import type { AgentEvent, ChannelSummary, ThreadDigest } from '../types'

// Last ≤10 {at,from} the sidebar's unread COUNT reads (mirrors the server-side cap in ChannelService).
const RECENT_CAP = 10

/**
 * Real-time sidebar unread, at ZERO marginal network cost.
 *
 * The unread dot/count for every channel is derived by `useUnreadCounts` purely from the
 * `['channels']` cache (`lastMessageAt` + `recentActivity`) vs a localStorage read-map — so it only
 * moved when `useChannels()` *refetched* (the safety-net poll). That's the "sidebar updates every
 * 20s" lag.
 *
 * Instead, tap the always-open workspace events firehose (`/api/sandbox/events`) — already shared by
 * the board + approval cards via the WS pool, so this adds NO new connection and NO polling. Each
 * cross-channel `message` event (gateway stamps `{ ts, channelId, detail.from }` for every post,
 * regardless of which channel the viewer is on) patches that channel's `lastMessageAt` +
 * `recentActivity` in place, so the dot/badge flips the instant the message lands.
 *
 * Scope is implicit + safe: we only patch a channel already present in this viewer's `['channels']`
 * cache (the server already returns only their channels), so an event for a channel they can't see
 * is a no-op.
 *
 * A second, lower-frequency signal also rides this firehose: a `channel` event (create/rename/archive/
 * membership change), emitted membership-BLIND by the gateway on every channel system row. A brand-new
 * channel isn't in the cache to patch — and the event deliberately carries no title/members — so we
 * refetch the authoritative, server-membership-scoped `['channels']` list instead. This is what makes a
 * channel an agent (e.g. Nomik) creates appear in the sidebar instantly rather than on the 60s poll.
 */
export function useChannelListRealtime(): void {
  const qc = useQueryClient()
  // The firehose is workspace-scoped, and so are the caches it patches. Keys MUST carry the active
  // workspace id to match useChannels/useThreads — otherwise these setQueryData writes target the
  // legacy unscoped key, miss the live query, and the sidebar silently stops updating after the
  // queries were scoped.
  const workspaceId = useActiveWorkspaceId()

  const onEvent = useCallback(
    (e: AgentEvent) => {
      // Channel lifecycle (created/renamed/archived/membership) — the payload is contentless by design,
      // so refetch the membership-scoped list rather than patch. listChannels is the server's tenant
      // fence: a non-member's refetch returns nothing new, so reacting to every workspace channel event
      // is safe (and rare — these fire at human/agent rate, not per message).
      if (e.kind === 'channel') {
        void qc.invalidateQueries({ queryKey: messagingKeys.channels(workspaceId ?? '') })
        return
      }
      if (e.kind !== 'message' || !e.channelId || !e.ts) return
      const channelId = e.channelId
      const at = e.ts
      const detail = e.detail as { from?: string; content?: string; threadRootId?: string } | undefined
      const from = detail?.from ?? e.agentId ?? ''

      // Thread reply → live-bump the aggregate "Threads" inbox badge. The badge (useTotalThreadUnread)
      // only counts threads the operator FOLLOWS, which are already in ['threads'], so incrementing the
      // matching digest's replyCount makes the badge real-time with no fetch. A reply to a thread not in
      // the cache (unfollowed / never seen) is ignored — it doesn't affect the badge until opened, and
      // the slow safety-net poll surfaces it for the Threads view. The poll remains authoritative, so
      // any transient drift self-heals on its next tick.
      if (detail?.threadRootId) {
        const rootId = detail.threadRootId
        qc.setQueryData<ThreadDigest[]>(messagingKeys.threadInbox(workspaceId ?? ''), (old) => {
          if (!old) return old
          const i = old.findIndex((t) => t.rootId === rootId)
          if (i === -1) return old
          const next = old.slice()
          next[i] = { ...old[i], replyCount: old[i].replyCount + 1, lastReplyAt: at }
          return next
        })
      }

      qc.setQueryData<ChannelSummary[]>(messagingKeys.channels(workspaceId ?? ''), (old) => {
        if (!old) return old
        const i = old.findIndex((c) => c.id === channelId)
        if (i === -1) return old // not in this viewer's list → ignore (naturally workspace-scoped)
        const c = old[i]
        // Idempotent: the active channel's own stream merge re-emits the same post; if the head of
        // recentActivity is already this exact {at,from}, skip — don't churn the cache (and the whole
        // sidebar render) for a no-op.
        const head = c.recentActivity?.[0]
        if (c.lastMessageAt === at && head?.at === at && head?.from === from) return old
        const recentActivity = [{ at, from }, ...(c.recentActivity ?? [])].slice(0, RECENT_CAP)
        const next = old.slice()
        next[i] = {
          ...c,
          lastMessageAt: at,
          lastMessagePreview: detail?.content ?? c.lastMessagePreview,
          recentActivity,
        }
        return next
      })
    },
    [qc, workspaceId],
  )

  useSandboxEventSocket(onEvent)
}
