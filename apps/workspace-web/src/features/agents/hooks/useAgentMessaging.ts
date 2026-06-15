import { useCallback, useEffect, useRef, useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { agentMessagingApi } from '../api/agent-messaging-api'
import { type ChannelMediaMode, type ChannelMessage, type ChannelPolicy, type ChatMessage, type MessageAudience } from '../types'
import { getOperatorId } from '@/features/auth/operator'
import { getActiveWorkspaceId, useActiveWorkspaceId } from '@/features/auth/activeWorkspace'
import { messagingKeys } from '../lib/queryKeys'
import { drain as drainOutbox, enqueue as enqueueOutbox } from '@/shared/lib/outbox'

// Invalidate a messaging list in the ACTIVE workspace ONLY. The mutations below
// are workspace-local actions (create/rename/delete a channel, start/stop an
// agent) — invalidating the bare `['agents']`/`['channels']` prefix matched every
// workspace's roster, needlessly marking inactive tenants stale (an extra fetch
// when the operator returns to them). Reading the live active id at invalidation
// time keeps the scope tight; `''` (no active workspace) matches nothing, which
// is the correct no-op. The factory mirrors the server's `${wsId}:${...}` fence.
const activeWs = (): string => getActiveWorkspaceId() ?? ''

// Oldest-loaded stream seq per channel (the cursor for paging older). Set when the newest page loads
// and advanced by useChannelHistory.loadOlder. Lives outside react-query because it's scroll state,
// not server data; the message list itself stays the react-query cache (shared with WS + optimistic).
// Keyed by workspace + channel for the same reason the query keys are: the global channel id is the
// shared literal 'global', so a channel-only key would hand workspace B the cursor from workspace A.
const channelCursors = new Map<string, number | null>()
const cursorKey = (workspaceId: string, channelId: string) => `${workspaceId}/${channelId}`

// R9 — safety-net polls aligned at 20s. The live paths (NATS activity + channel
// events WS) are the primary source of truth; these refetches just catch missed
// adds/removes/role-changes (rare). Previously 4s + 5s + 10s overlapped → ~3 background
// requests per 10s window per workspace + per browser tab. After WebSocket pool
// dedup + this alignment, background HTTP churn is cut ~3×.
const SAFETY_NET_REFETCH_MS = 20_000

// `enabled` (default true) lets a caller defer the fetch+poll — e.g. the
// WorkspaceShell command palette only needs the roster while it's open, so it
// passes `palette.open` to avoid polling agents on every non-chat surface.
export function useAgents(enabled = true) {
  // The agent roster is workspace-scoped (X-Workspace-Id). The workspace id MUST be in the
  // queryKey — otherwise a workspace switch leaves the key unchanged, staleTime suppresses the
  // refetch, and the persisted ['agents'] cache (PERSIST_KEYS) keeps showing the previous
  // workspace's agents even across a hard reload. useActiveWorkspaceId is reactive, so the key
  // flips on switch → React Query fetches the new workspace's roster.
  const workspaceId = useActiveWorkspaceId()
  return useQuery({
    enabled: enabled && !!workspaceId,
    queryKey: messagingKeys.agents(workspaceId ?? ''),
    queryFn: () => agentMessagingApi.listAgents(),
    refetchInterval: SAFETY_NET_REFETCH_MS,
  })
}

export function useChannels(enabled = true) {
  // Workspace-scoped + persisted — same rule as useAgents: workspaceId in the key or a switch
  // serves the prior workspace's channels (and survives a reload via the persisted cache).
  const workspaceId = useActiveWorkspaceId()
  return useQuery({
    enabled: enabled && !!workspaceId,
    queryKey: messagingKeys.channels(workspaceId ?? ''),
    queryFn: () => agentMessagingApi.listChannels(),
    // Unread (lastMessageAt/recentActivity) is now LIVE via useChannelListRealtime, which patches this
    // cache from the events firehose the instant a message lands — so this poll is no longer the unread
    // path. It stays only as a slow backstop for the rarer signals NOT on the firehose (a peer adding
    // you to a group, role/quiet/title edits by others); local mutations invalidate ['channels'] on
    // success, so this only catches OTHER actors' changes. 60s keeps that eventually-consistent at
    // negligible cost.
    refetchInterval: 60_000,
  })
}

export function useChannelMessages(channelId: string | null) {
  const workspaceId = useActiveWorkspaceId()
  return useQuery({
    queryKey: messagingKeys.channelMessages(workspaceId ?? '', channelId ?? ''),
    // Load the newest page via the cursor endpoint and remember the cursor for paging older.
    queryFn: async () => {
      const { messages, nextCursor } = await agentMessagingApi.getChannelHistory(channelId as string, { limit: 80 })
      channelCursors.set(cursorKey(workspaceId as string, channelId as string), nextCursor)
      return messages
    },
    enabled: !!channelId && !!workspaceId,
    // WS (useChannelStream) is the primary live path; this is just a slow safety-net resync.
    refetchInterval: 30000,
    // Channel switches feel native: render the previous channel's last snapshot
    // immediately on revisit, then revalidate in background. Combined with the
    // 30s refetchInterval safety net + the live WS, the visible cache is never
    // more than seconds stale. `staleTime: 10s` keeps the immediate revisit
    // from triggering a needless refetch. (R2 / A2 — supersedes gcTime: 0 which
    // was nuking the cache on every navigation and producing a reload-feel.)
    staleTime: 10_000,
    placeholderData: keepPreviousData,
    // Surface load errors (404 on a deleted channel id, 500s, network drops)
    // to the nearest ErrorBoundary instead of returning [] silently — the
    // boundary renders an inline "Couldn't load this view" card with retry.
    throwOnError: true,
  })
}

// Reverse-infinite-scroll loader: prepends the next older page into the same react-query cache the
// live list uses, and advances the per-channel cursor. `hasMore` is false once the start is reached.
export function useChannelHistory(channelId: string | null) {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [exhausted, setExhausted] = useState(false)
  const loadingRef = useRef(false)

  // Reset paging state when the channel changes so a previously-exhausted channel doesn't leave the
  // next one unable to page older history.
  useEffect(() => { setExhausted(false); setLoadingOlder(false); loadingRef.current = false }, [channelId])

  const loadOlder = useCallback(async () => {
    if (!channelId || !workspaceId || loadingRef.current) return
    const ck = cursorKey(workspaceId, channelId)
    const cursor = channelCursors.get(ck)
    if (cursor === undefined) return // newest page not loaded yet — retry on a later scroll tick
    if (cursor === null) { setExhausted(true); return } // reached the beginning
    loadingRef.current = true
    setLoadingOlder(true)
    try {
      const { messages, nextCursor } = await agentMessagingApi.getChannelHistory(channelId, { before: cursor, limit: 80 })
      qc.setQueryData<ChannelMessage[]>(messagingKeys.channelMessages(workspaceId, channelId), (old) => {
        const list = old ?? []
        const have = new Set(list.map((m) => m.id))
        const older = messages.filter((m) => !have.has(m.id))
        return older.length ? [...older, ...list] : list // PREPEND older history
      })
      channelCursors.set(ck, nextCursor)
      if (nextCursor == null) setExhausted(true)
    } catch { /* transient — leave cursor for retry */ } finally {
      loadingRef.current = false
      setLoadingOlder(false)
    }
  }, [channelId, workspaceId, qc])

  return { loadOlder, loadingOlder, hasMore: !exhausted }
}

interface PostVars {
  content: string
  clientId: string
  // MENTIONS-PROTOCOL D-MEN-3 — optional structured mentions, forwarded to the runtime-api so the
  // server resolver merges them with body-parse. Picked from the composer's @-menu.
  mentions?: ReadonlyArray<string>
  // MESSAGE-CORRECTION-SPEC — id of the message this one corrects. Stamped onto the optimistic temp
  // (so the "✎ corrected" marker shows instantly) and sent to the server, which links + skips dispatch.
  correctsId?: string
  // next-UX P1 (scoped messages, frame 08) — the operator's scoping request. Stamped onto the
  // optimistic temp (the lockbar shows instantly) and clamped server-side before storage.
  audience?: MessageAudience
}

export function usePostMessage(channelId: string | null) {
  const qc = useQueryClient()
  const workspaceId = useActiveWorkspaceId()
  const key = messagingKeys.channelMessages(workspaceId ?? '', channelId ?? '')
  return useMutation({
    mutationFn: ({ content, clientId, mentions, correctsId, audience }: PostVars) => agentMessagingApi.postToChannel(channelId as string, content, clientId, mentions, correctsId, audience),
    // Optimistic: show the operator's bubble immediately (pending), reconciled by clientId below.
    onMutate: ({ content, clientId, correctsId, audience }) => {
      const temp: ChatMessage = {
        kind: 'chat', id: clientId, clientId, channelId: channelId ?? '', from: getOperatorId(),
        mentions: [], content, timestamp: new Date().toISOString(), pending: true,
        ...(correctsId ? { correctsId } : {}),
        ...(audience ? { audience } : {}),
      }
      qc.setQueryData<ChannelMessage[]>(key, (old) => [...(old ?? []), temp])
      return { clientId }
    },
    onSuccess: ({ message }, _vars, ctx) => {
      qc.setQueryData<ChannelMessage[]>(key, (old) => {
        const list = old ?? []
        const idx = list.findIndex((m) => m.kind !== 'system' && (m.clientId === ctx?.clientId || m.id === ctx?.clientId))
        if (idx !== -1) { const next = list.slice(); next[idx] = message; return next }
        if (list.some((m) => m.id === message.id)) return list
        return [...list, message]
      })
    },
    onError: (_e, vars, ctx) => {
      // Park the failed send in the IDB outbox keyed by clientId; the next
      // `online` event (or next app mount) drains it. Optimistic temp stays
      // in the cache marked pending — same UX as a slow network, just with
      // a real backing store if the user closes the lid.
      if (channelId) {
        void enqueueOutbox({
          clientId: vars.clientId,
          channelId,
          content: vars.content,
          mentions: vars.mentions ?? [],
        })
        return
      }
      qc.setQueryData<ChannelMessage[]>(key, (old) => (old ?? []).filter((m) => m.kind === 'system' || m.clientId !== ctx?.clientId))
    },
  })
}

// One-time install: when the browser comes back online, replay every
// outbox entry through the live postToChannel endpoint. Mounted at app
// boot (App.tsx); also runs an initial drain on first call so a refresh
// while online recovers anything that was queued just before reload.
let outboxBound = false
export function bindOutboxDrain(): void {
  if (outboxBound || typeof window === 'undefined') return
  outboxBound = true
  const replay = () => {
    void drainOutbox(async (e) => {
      await agentMessagingApi.postToChannel(e.channelId, e.content, e.clientId, e.mentions)
    })
  }
  window.addEventListener('online', replay)
  if (navigator.onLine) replay() // resync on mount in case messages queued before reload
}

// ── Agent dashboard (host-side observability) ──────────────────────────────────
export function useAgentProfile(agentId: string | null) {
  return useQuery({
    queryKey: ['agent-profile', agentId],
    queryFn: () => agentMessagingApi.getAgentProfile(agentId as string),
    enabled: !!agentId,
    refetchInterval: 5000,
  })
}

export function useAgentMetrics(agentId: string | null, refetchMs = 4000) {
  return useQuery({
    queryKey: ['agent-metrics', agentId],
    queryFn: () => agentMessagingApi.getAgentMetrics(agentId as string),
    enabled: !!agentId,
    refetchInterval: refetchMs, // docker stats + token aggregate; fleet rows poll slower to bound load
  })
}

export function useAgentSessions(agentId: string | null) {
  return useQuery({
    queryKey: ['agent-sessions', agentId],
    queryFn: () => agentMessagingApi.getAgentSessions(agentId as string),
    enabled: !!agentId,
    refetchInterval: 8000,
  })
}

export function useSessionContext(agentId: string | null, tid: string | null) {
  return useQuery({
    queryKey: ['session-context', agentId, tid],
    queryFn: () => agentMessagingApi.getSessionContext(agentId as string, tid as string),
    enabled: !!agentId && !!tid,
  })
}

export function useAgentLedger(agentId: string | null, enabled = true) {
  return useQuery({
    queryKey: ['agent-ledger', agentId],
    queryFn: () => agentMessagingApi.getAgentLedger(agentId as string),
    enabled: !!agentId && enabled,
    refetchInterval: 10000,
  })
}

export function useClearSession(agentId: string | null) {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (tid: string) => agentMessagingApi.clearSession(agentId as string, tid),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['agent-sessions', agentId] })
      qc.invalidateQueries({ queryKey: ['agent-metrics', agentId] })
    },
  })
}

export function useCreateGroup() {
  const qc = useQueryClient()
  return useMutation({
    // WS5 (D-VOICE-34) — `media` makes the new channel a voice/video room.
    // P5 — `private` makes the new channel a #leadership-style locked channel (memberIds = the ACL).
    mutationFn: (input: { title: string; memberIds: string[]; policy?: Partial<ChannelPolicy>; media?: { mode: ChannelMediaMode; enabled?: boolean }; private?: boolean }) =>
      agentMessagingApi.createGroup(input.title, input.memberIds, input.policy, input.media, input.private),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.channels(activeWs()) }),
  })
}

export function useUpdateChannel() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { channelId: string; patch: { title?: string; memberIds?: string[]; policy?: Partial<ChannelPolicy>; quiet?: boolean } }) =>
      agentMessagingApi.updateChannel(input.channelId, input.patch),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.channels(activeWs()) }),
  })
}

export function useDeleteChannel() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (channelId: string) => agentMessagingApi.deleteChannel(channelId),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.channels(activeWs()) }),
  })
}

export function useSetAlias() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (input: { agentId: string; alias: string }) => agentMessagingApi.setAlias(input.agentId, input.alias),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: messagingKeys.agents(activeWs()) })
      qc.invalidateQueries({ queryKey: messagingKeys.channels(activeWs()) })
    },
  })
}

export function useCancelAgent() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (agentId: string) => agentMessagingApi.cancelAgent(agentId),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.agents(activeWs()) }),
  })
}

export function useCancelAll() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: () => agentMessagingApi.cancelAll(),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.agents(activeWs()) }),
  })
}

// Pause/Wake are pure runtime state (worker standby ↔ awake) — no metadata change, so they don't
// invalidate the agents list. The roster's standby map reflects on its own poll/heartbeat tick.
export function usePauseAgent() {
  return useMutation({ mutationFn: (agentId: string) => agentMessagingApi.pauseAgent(agentId) })
}
export function useWakeAgent() {
  return useMutation({ mutationFn: (agentId: string) => agentMessagingApi.wakeAgent(agentId) })
}

// Stop/Start flip agents-api metadata (active ↔ stopped) and tear down / spin up containers.
// Invalidate the agents query so the fleet view picks up the status change.
export function useStopAgent() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (agentId: string) => agentMessagingApi.stopAgent(agentId),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.agents(activeWs()) }),
  })
}
export function useStartAgent() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: (agentId: string) => agentMessagingApi.startAgent(agentId),
    onSuccess: () => qc.invalidateQueries({ queryKey: messagingKeys.agents(activeWs()) }),
  })
}

export interface RecreateAgentInput {
  agentId: string
  freshConversation?: boolean
  wipeMemory?: boolean
  purgeChat?: boolean
  persona?: Record<string, unknown>
  model?: string
  name?: string
}

export function useRecreateAgent() {
  const qc = useQueryClient()
  return useMutation({
    mutationFn: ({ agentId, ...opts }: RecreateAgentInput) => agentMessagingApi.recreateAgent(agentId, opts),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: messagingKeys.agents(activeWs()) })
      qc.invalidateQueries({ queryKey: messagingKeys.channels(activeWs()) })
    },
  })
}
