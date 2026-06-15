// Per-turn run id — the spine of the turn/transcript model (AGENT-TURN-AND-ORDERING.md §4).
//
// The worker mints one runId per turn (at dispatch) and stamps it on every activity event of that
// turn. The agent's reply is published by the squad MCP, but the in-process MCP tool dispatch
// (`mcp/asTools.ts`) runs in THIS worker process — so it reads the current turn's runId here and
// injects it into the send_message call, letting `deliverToInbox` stamp the SAME id on the
// persisted transcript message. Result: a message and its activity turn share one id, so the trace
// binds by exact match (not timestamp proximity) and survives reload.
//
// R3 — acting-principal race (CONNECTOR-PRINCIPAL-BINDING §9.2, the Alice/Bob run-snapshot rule).
// A single thread (a shared channel both Alice and Bob post in) can have MORE THAN ONE turn dispatched
// before the engine drains them: the worker enqueues turns to the engine and keeps pulling the inbox,
// so Bob's turn can be dispatched while Alice's turn is still mid-flight making async tool calls. The
// engine processes a thread's turns strictly ONE-AT-A-TIME in enqueue order (the same FIFO as
// agent-worker's `pendingAck`). So we keep a FIFO QUEUE of in-flight turns per thread and asTools reads
// the HEAD — the turn the engine is CURRENTLY executing. A later turn's dispatch appends to the tail
// and can NEVER mutate the in-flight head, so Alice's connector call always resolves Alice's binding,
// never Bob's. (A single, mutable `Map<thread, ctx>` slot — the prior design — let Bob's dispatch
// overwrite Alice's acting principal mid-turn: the live R3 leak this closes.)
//
// Lifecycle (mirrors `pendingAck`, 1:1 with engine turns): pushCurrentRun at dispatch · completeCurrentRun
// on turn_result (advances the head to the next queued turn) · clearCurrentRuns on session teardown
// (crash/cost-cap/dispose/eviction — any still-queued turns are stale; a recreated session re-enqueues
// its pendings WITHOUT a run context, so they fail-closed to workspace-shared bindings, the safe direction).
//
// Process-local Map: shared between the dispatch loop and asTools because both live in the worker bundle.
// The mcp-agent-server is a separate process and never reads this — it receives the runId on the wire.

interface RunCtx {
  runId: string;
  traceId?: string;
  channelId?: string;
  thread?: string;
  // CONNECTOR-PRINCIPAL-BINDING §9.2 — the runtime-api-signed X-Waker-Assertion for THIS turn,
  // snapshotted at dispatch (run-immutable: a later coalesced message — or a later turn dispatched on
  // this thread — can't mutate an in-flight call's acting principal). asTools injects it onto connector
  // calls. Absent ⇒ autonomous / mixed-batch ⇒ personal bindings fail-closed.
  wakerAssertion?: string;
  // CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human this turn acts on
  // behalf of (advisory, the same single-distinct principal the assertion was minted for). Stamped
  // on the tool_use activity event so the in-chat provenance chip can render "acting as Alice".
  // ADVISORY ONLY — never an authorization input; the signed wakerAssertion is the sole authority.
  actingPrincipalId?: string;
  // next-UX P2 NDB-2 (goal spine) — the goal this turn serves, snapshotted at dispatch from the
  // inbound InboxMessage.currentGoalId. asTools overwrites the internal `goalId` field on tools
  // whose schema declares it (board_task_create, send_message, say) so goal attribution is
  // CONTEXT-STAMPED, never model-set (IMPLEMENTATION-PLAN invariant #4 — same posture as
  // wakerAssertion, advisory like actingPrincipalId: it feeds correlation columns, not authz).
  currentGoalId?: string;
  // 🧭 AUTO MODEL ROUTING — the model + effort the engine ROUTED this turn to. Unlike the other
  // fields (snapshotted at dispatch), these are set by the engine AFTER it routes (setCurrentModel),
  // before the tool loop runs — so asTools can stamp them onto the turn's send_message/say replies
  // (the model badge on agent-initiated messages, not just the turn_result auto-reply).
  model?: string;
  effort?: string;
}

// FIFO queue of in-flight turns per thread (head = the turn the engine is currently executing).
const byThread = new Map<string, RunCtx[]>();

/** The in-flight (head-of-queue) turn for `threadId` — the one the engine is currently executing. */
function head(threadId: string): RunCtx | undefined {
  return byThread.get(threadId)?.[0];
}

/** Append the turn now being DISPATCHED on `threadId` to the tail of its FIFO (called at dispatch).
 *  traceId propagates Q4 / AGENT-NATS-PROTOCOL §12 cross-hop correlation across delegate/automation
 *  chains. channelId + thread are the inbound conversation scope — asTools injects them as DEFAULTS
 *  into MCP tools whose input schema declares those fields. `wakerAssertion` (CONNECTOR-PRINCIPAL-BINDING
 *  §9.2) is injected onto connector-action calls as the X-Waker-Assertion header. Appending (not
 *  overwriting) is the R3 fix: a turn dispatched while an earlier one is still in flight queues behind
 *  it and cannot redirect the in-flight turn's connector calls. */
export function pushCurrentRun(
  threadId: string,
  runId: string,
  traceId?: string,
  channelId?: string,
  thread?: string,
  wakerAssertion?: string,
  actingPrincipalId?: string,
  currentGoalId?: string,
): void {
  const ctx: RunCtx = { runId, traceId, channelId, thread, wakerAssertion, actingPrincipalId, currentGoalId };
  const q = byThread.get(threadId);
  if (q) q.push(ctx);
  else byThread.set(threadId, [ctx]);
}

/** Retire the just-completed (head) turn on `threadId` — called on turn_result, 1:1 with engine turns
 *  (FIFO-aligned with agent-worker's pendingAck.shift()). The next queued turn becomes the new head. */
export function completeCurrentRun(threadId: string): void {
  const q = byThread.get(threadId);
  if (!q) return;
  q.shift();
  if (q.length === 0) byThread.delete(threadId);
}

/** Drop EVERY queued turn for `threadId` — called on session teardown (the events() generator ended:
 *  crash, cost cap, dispose, or eviction). Any turns still queued never produced a turn_result, so they
 *  are stale; a recreated session re-enqueues its pendings without a run context → personal bindings
 *  fail-closed (the safe direction). Guarantees a torn-down session leaves no stale head behind. */
export function clearCurrentRuns(threadId: string): void {
  byThread.delete(threadId);
}

/** The runId of the in-flight turn on `threadId`, or undefined if none is active. */
export function getCurrentRun(threadId: string): string | undefined {
  return head(threadId)?.runId;
}

/** Q4 — the cross-hop traceId for the in-flight turn (optional). asTools includes it in the
 *  stamps it injects into send_message/broadcast so the produced reply carries the same trace. */
export function getCurrentTrace(threadId: string): string | undefined {
  return head(threadId)?.traceId;
}

/** Raw channel id of the in-flight turn (no `:t:<thread>` suffix). asTools injects this as a
 *  DEFAULT into MCP tool args when the tool's schema declares a `channelId` field. */
export function getCurrentChannel(threadId: string): string | undefined {
  return head(threadId)?.channelId;
}

/** Slack-thread root id of the in-flight turn (only set when the inbound message targeted a
 *  thread). Paired with getCurrentChannel — asTools injects both as defaults when the tool's
 *  schema declares them and the agent didn't pass an explicit value. */
export function getCurrentThread(threadId: string): string | undefined {
  return head(threadId)?.thread;
}

/** CONNECTOR-PRINCIPAL-BINDING §9.2 — the runtime-api-signed waker assertion for the in-flight
 *  turn. asTools injects this as the X-Waker-Assertion onto connector-action calls whose schema
 *  declares a `wakerAssertion` field. Undefined ⇒ no trusted waker ⇒ personal bindings fail-closed. */
export function getCurrentWakerAssertion(threadId: string): string | undefined {
  return head(threadId)?.wakerAssertion;
}

/** CONNECTOR-PRINCIPAL-BINDING-LIVE-HARDENING (accountability UX) — the human the in-flight turn acts
 *  on behalf of (advisory display id for the provenance chip). Undefined ⇒ autonomous / mixed-batch
 *  ⇒ the chip shows nothing (consistent with personal bindings being unreachable). Never an authz input. */
export function getCurrentActingPrincipal(threadId: string): string | undefined {
  return head(threadId)?.actingPrincipalId;
}

/** next-UX P2 NDB-2 (goal spine) — the goal the in-flight turn serves. asTools overwrites the
 *  internal `goalId` field on goal-stamped tools with this value (or strips a model-supplied one
 *  when undefined), so goal attribution is context-derived, never agent-set. Undefined ⇒ the turn
 *  carries no goal ⇒ downstream rows stay goal-unattributed (NULL, the pre-goal behavior). */
export function getCurrentGoalId(threadId: string): string | undefined {
  return head(threadId)?.currentGoalId;
}

/** 🧭 AUTO MODEL ROUTING — the engine records the model + effort it routed this turn to (after
 *  routing, before the tool loop) on the in-flight (head) turn, so asTools can stamp them onto
 *  send_message/say replies. Safe no-op if there's no in-flight turn for the thread. */
export function setCurrentModel(threadId: string, model: string, effort?: string): void {
  const h = head(threadId);
  if (h) { h.model = model; if (effort) h.effort = effort; }
}

/** 🧭 AUTO MODEL ROUTING — the model the in-flight turn routed to (for the per-message badge). */
export function getCurrentModel(threadId: string): string | undefined {
  return head(threadId)?.model;
}

/** 🧭 AUTO MODEL ROUTING — the reasoning effort the in-flight turn routed to. */
export function getCurrentEffort(threadId: string): string | undefined {
  return head(threadId)?.effort;
}
