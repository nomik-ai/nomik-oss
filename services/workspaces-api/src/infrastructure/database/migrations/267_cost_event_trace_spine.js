// 🟡 INFRASTRUCTURE LAYER — INTERACTION-TRACE Phase 1 — the saga span spine.
//
// Spec: docs/specs/INTERACTION-TRACE.md §1 (the OTel-native span DAG).
//
// The richest per-turn / per-action data already lands durably (cost_event = the turn
// record; tool_event + llm_call_event = the child actions, joined by run_id). What was
// MISSING is the cross-turn correlation that turns a pile of independent turns back into
// ONE interaction:
//
//   - trace_id                — the SAGA key. Every turn caused by one stimulus (a human
//                               message, an approval wake, a schedule tick) shares it,
//                               propagated across the NATS boundary on the inbox envelope
//                               (worker: sess.traceId, AGENT-NATS-PROTOCOL §12 / Q4). It
//                               already rides every activity log line + channel message;
//                               this lands it in the durable ledger so "all turns in this
//                               interaction" becomes a single indexed query instead of a
//                               NATS-stream reconstruction.
//   - parent_run_id           — the CAUSAL tree edge. When turn A delegates to / spawns /
//                               @mentions agent B, A's runId rides B's trigger envelope
//                               (inboxEnvelope.runId). B records it here → the saga DAG's
//                               who-caused-whom is exact, not inferred. NULL = a root turn
//                               (human-triggered or self-start; no upstream turn).
//   - triggered_by_message_ids — the MESSAGE→TURN edges. The (coalesced, drain-to-latest)
//                               set of inbound message ids this turn consumed. Many-to-many
//                               with the turn: M messages can collapse into 1 turn, and 1
//                               message can fan out to N turns (broadcast / multi-mention).
//                               A plain array is the honest encoding (OTel span links).
//
// All three are NULL/empty on historical rows and on producers that don't yet emit them
// (older workers, self-start turns with no trigger). The cost insert path carries them
// through from values ALREADY in scope at the worker emit site — no new hot-path compute.
//
// Children (tool_event / llm_call_event) are intentionally NOT denormalized with trace_id:
// they join to this row via the existing indexed run_id, and the read API resolves a trace
// to its run_ids here first. Add the denormalized column later only if a single-table scan
// is ever shown to matter.

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.cost_event
      ADD COLUMN IF NOT EXISTS trace_id                 UUID,
      ADD COLUMN IF NOT EXISTS parent_run_id            UUID,
      ADD COLUMN IF NOT EXISTS triggered_by_message_ids TEXT[];

    -- The saga query: "every turn in this interaction, newest first." Workspace-scoped
    -- so it composes with the cost_event RLS policy; partial so only post-Phase-1 rows
    -- (the ones with a trace_id) participate.
    CREATE INDEX IF NOT EXISTS idx_cost_event_trace
      ON workspace.cost_event (workspace_id, trace_id, ts DESC)
      WHERE trace_id IS NOT NULL;

    -- The causal-tree walk: "what turns did this turn cause." Powers the DAG's
    -- parent→children expansion from any node.
    CREATE INDEX IF NOT EXISTS idx_cost_event_parent_run
      ON workspace.cost_event (parent_run_id)
      WHERE parent_run_id IS NOT NULL;

    -- The "paste a message id, which interaction did it trigger" lookup. GIN over the
    -- array so messageId = ANY(triggered_by_message_ids) is an index probe, not a scan.
    CREATE INDEX IF NOT EXISTS idx_cost_event_triggered_by
      ON workspace.cost_event USING GIN (triggered_by_message_ids);
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_cost_event_triggered_by;
    DROP INDEX IF EXISTS workspace.idx_cost_event_parent_run;
    DROP INDEX IF EXISTS workspace.idx_cost_event_trace;
    ALTER TABLE workspace.cost_event
      DROP COLUMN IF EXISTS triggered_by_message_ids,
      DROP COLUMN IF EXISTS parent_run_id,
      DROP COLUMN IF EXISTS trace_id;
  `);
};
