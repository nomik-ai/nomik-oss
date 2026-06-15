// Single source of truth for the messaging feature's React Query keys.
//
// Every channel-scoped cache MUST lead with the active workspace id, because a
// channel id is only unique WITHIN a workspace. The global channel is the shared
// literal `'global'` (GLOBAL_CHANNEL_ID) in every workspace — and it's exactly
// the channel every workspace switch lands on — so a key without the workspace
// id collides: after a switch you'd see the previous workspace's #general
// transcript, and (because `channel-messages` is persisted) it would survive a
// reload. Server-side these caches are already scoped as `${wsId}:${channelId}`;
// this factory is the client mirror of that boundary.
//
// Each key leads with a stable string head so the persist allow-list (App.tsx
// PERSIST_KEYS, matched on `queryKey[0]`) and prefix invalidation (e.g.
// `invalidateQueries(['channels'])`) keep working unchanged.
export const messagingKeys = {
  agents: (workspaceId: string) => ['agents', workspaceId] as const,
  channels: (workspaceId: string) => ['channels', workspaceId] as const,
  /** The cross-channel "Threads" inbox feed — NOT a single thread's replies. */
  threadInbox: (workspaceId: string) => ['threads', workspaceId] as const,
  /** A channel's transcript (the visible chat history). */
  channelMessages: (workspaceId: string, channelId: string) =>
    ['channel-messages', workspaceId, channelId] as const,
  /**
   * Prefix for EVERY channel's transcript in one workspace — use as an
   * `invalidateQueries` filter when an action changes how messages render
   * across all channels of the active workspace (e.g. the operator renaming
   * themselves, which relabels their authored messages). Scopes the sweep to
   * one tenant instead of the bare `['channel-messages']` prefix.
   */
  channelMessagesInWorkspace: (workspaceId: string) =>
    ['channel-messages', workspaceId] as const,
  /** One thread's replies, hanging off a root message in a channel. */
  thread: (workspaceId: string, channelId: string, rootId: string) =>
    ['thread', workspaceId, channelId, rootId] as const,
} as const
