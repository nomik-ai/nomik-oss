// 🔵 DOMAIN LAYER - Operator message drafts.
//
// Unsent composer text the operator started somewhere (a channel, a DM, or a thread) and hasn't sent
// yet. Host-only and per-operator — NOT part of the agent-shared board contract in Board.ts, so the
// in-container MCP server never sees these. Persisted in its own KV bucket so a draft survives a
// refresh and follows the operator across sessions/devices.

export interface Draft {
  /** Where the draft belongs: a channelId, or `${channelId}:t:${rootId}` for a thread reply. */
  scope: string;
  text: string;
  /** Epoch ms; the clock for last-write-wins reconciliation between devices. */
  updatedAt: number;
}

export const DRAFTS_BUCKET = 'AGENT_DRAFTS';
/** Abandoned drafts self-expire so the bucket stays bounded (per-key TTL, like AGENT_FLOOR). */
export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
