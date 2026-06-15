// 🔵 DOMAIN LAYER - Agent activity/event model.
//
// Two shapes sit on top of the worker's NDJSON activity feed (agents.activity.<id>):
//   - MessageTrace: the "thought · N tools · $cost" detail bound to a single chat
//     message (embedded into ChannelMessage so it survives reload/roster change).
//   - AgentEvent: a normalized, one-line-summarized envelope for the global event
//     trace + read-only trace channels (the in-app successor to qa/watch-agent.mjs).

/** A team skill applied to a turn (slug + human title) — surfaced as a "skill used" chip on the agent's
 *  reply. Populated from `skill_applied` (influence path) and `skill_load` tool calls (pull path). */
export interface SkillRef {
  name: string;
  title: string;
}

/** One step inside a turn's trace. */
export interface TraceLine {
  // 'skill' — a team skill was applied/loaded this turn (distinct dot color from a plain tool call).
  kind: 'tool' | 'text' | 'result' | 'skill';
  label: string; // tool name, or assistant text, or tool reply
  detail?: string; // tool input summary (tool lines only)
  /** result lines only — true=ok, false=error. Drives the dot color (info vs negative). */
  ok?: boolean;
  /** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human a connector tool_use
   *  acted on behalf of (advisory principal id). Carried onto the DURABLE/reconstructed trace so the
   *  in-chat "acting as {name}" provenance chip survives a page refresh, not just the live stream. */
  actingPrincipalId?: string;
}

/** The trace of a single agent turn, bound to the message it produced. */
export interface MessageTrace {
  lines: TraceLine[];
  tools: number;
  costUsd?: number;
  startedAt?: string;
  endedAt?: string;
  // The turn's runId (AGENT-TURN-AND-ORDERING.md §4) — binds this trace to the message carrying
  // the same runId by EXACT match on read, instead of timestamp proximity.
  runId?: string;
  // Per-turn reliability telemetry — emitted by the engine on `turn_result` (M3/M8/M9 of
  // AGENT-EFFICIENCY-AND-MEASUREMENT.md). Surfaced under each agent reply so the operator can
  // distinguish "the model took its time" from "the scaffolding was slow". See
  // docs/specs/AGENT-RUNTIME/LATENCY-AUDIT-AND-FIXES.md F6.
  latencyMs?: number;
  ttftMs?: number;
  cacheHitRate?: number; // 0–1
  // Team skills applied to this turn — the influence path (RULES inline-pushed, `skill_applied`) and
  // the pull path (a `skill_load` tool call). Surfaced as "skill used" chips on the agent's reply.
  skills?: SkillRef[];
}

export type AgentEventKind =
  | 'activity'
  | 'presence'
  | 'message'
  | 'inbox'
  | 'board' // a task was created/claimed/updated (detail = Task)
  | 'approval' // an approval was requested/resolved (detail = Approval)
  | 'floor' // a channel floor was raised/released (detail = FloorToken)
  | 'workflow' // a feature pipeline started/advanced/completed (detail = { workflow })
  | 'orchestration' // an agent self-organized: channel_create/request_help/join_channel/leave_channel/etc (event = action)
  | 'channel' // a channel was created/renamed/archived or its membership changed (event = SystemEvent). Membership-BLIND firehose signal — channelId only, never title/members — so the FE refetches the membership-scoped channel list. Makes an agent-created channel appear in the sidebar instantly instead of on the 60s poll.
  | 'widget' // W-5 — a living agent-authored widget changed (detail = { id, version, doc }); FE overlays the rendered surface in place by id
  | 'connector' // Connector Plane — a workspace connector binding activated/revoked (event = 'activated'|'revoked', detail = { kind, status }). Membership-blind signal: the FE refetches the bindings query so in-chat connect cards flip from the SOURCE OF TRUTH (no agent / widget-KV path).
  | 'record'; // Records Plane — a record was created/updated/linked/commented (event = op, detail = { objectType, recordId }). Membership-BLIND, ids-only firehose: the FE refetches the RLS-scoped records list (no field values ride the workspace-global socket). RECORDS-NOTION-GRADE-SPEC §7.4.

/** Normalized event for the global trace + trace channels. The server emits raw fields ONLY
 *  (no pre-rendered text) — the frontend renders display labels from `kind`/`event`/`agentId`/
 *  `detail` against its own roster (multi-tenant correct + per-viewer rendering). */
export interface AgentEvent {
  ts: string; // ISO
  kind: AgentEventKind;
  /** PR4 fix-forward (2026-05-26) — workspace tenant ID. When set, the per-
   *  workspace events WS filter forwards by this field directly instead of
   *  resolving agentId → workspace via AGENT_WORKSPACE_RESOLVER (which can
   *  cache-miss for post-boot agents and silently drop events — exactly the
   *  failure mode that left the "Approvals waiting on you" dock stale).
   *  Optional for back-compat with emit sites that haven't been updated;
   *  the WS falls back to the resolver lookup when absent. */
  workspaceId?: string;
  agentId?: string; // subject of the event
  channelId?: string; // for message/channel events
  event?: string; // worker event name (tool_use, turn_result, …) or join/leave/online/offline
  detail?: unknown; // tool input, full text, payload (Task/Approval/FloorToken/Workflow/etc.)
  costUsd?: number;
  run?: string; // turn runId (AGENT-TURN-AND-ORDERING.md §4) — lets the live UI bind a turn to its message by exact id
}

export interface ActivityQuery {
  limit: number;
  sinceISO?: string;
  agentId?: string; // for the global feed: optional filter
  thread?: string;  // feed-anchoring: scope to one conversation thread (AGENT-NATS-PROTOCOL App D.2)
}

/**
 * AGENT-RUNTIME-IMAGE-VERSIONING.md §7 + §10 — locked event-name constants
 * for the image-versioning surface. Used at every emit site so the gateway
 * + the toAgentEvent mapper share one source of truth (a typo here is a
 * compile-time error, not a silently-dropped frontend filter).
 */
export const RUNTIME_IMAGE_EVENT = {
  /** Worker self-reports its baked-in identity on session boot (§5, §7.1). */
  IDENTITY: 'runtime_identity',
  /** Host-side label vs worker-env divergence detected (§6.2). */
  IDENTITY_MISMATCH: 'runtime_identity_mismatch',
  /** runtime-api refreshed its latestImage cache after `rebuild-recreate.sh` (§8). */
  LATEST_UPDATED: 'latest_image_updated',
} as const;
export type RuntimeImageEventName = (typeof RUNTIME_IMAGE_EVENT)[keyof typeof RUNTIME_IMAGE_EVENT];
