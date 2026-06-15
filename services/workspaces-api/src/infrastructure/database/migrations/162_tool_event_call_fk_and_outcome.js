// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 1 — cross-table linkage + outcome placeholder.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §16.2 D-LA-6 (tool→call attribution) + ASK-LA-5 (cost-per-
// outcome v1 ships join key only; v2 wires the outcome signal in a future spec).
//
// Two unrelated additions bundled because both are pure ALTER-TABLE column adds that exist
// purely as join keys / placeholders.
//
// 1. workspace.tool_event.call_event_id — references the llm_call_event row that produced this
//    tool call (the model response yielding the tool_use block). Multiple tool_events share one
//    call_event_id when a single model response emits N tool_use blocks. Direct attribution,
//    avoids reconstruction via (run_id, turn_seq, call_seq) at query time. NULL initially because
//    the worker populates it from the in-scope call event_id at emit time.
//
// 2. workspace.cost_event.run_outcome — TEXT NULL placeholder for the future cost-per-outcome
//    metric (S-LA-10). Per resolved ASK-LA-5: v1 lands the column so the schema is ready; v2 of
//    this spec wires the outcome signal (run completion flag from agent-worker) and the Phase-4
//    panel lights up. v1 panel ships with empty state placeholder.

exports.up = async function (pool) {
  return pool.query(`
    -- 1. tool_event → llm_call_event attribution FK column.
    -- NOT a hard FK (no REFERENCES) — retries can land out of order in rare reordering
    -- scenarios; we resolve by event_id at query time, not at insert time.
    ALTER TABLE workspace.tool_event
      ADD COLUMN IF NOT EXISTS call_event_id UUID;

    -- Index for the join path: 'find all tools produced by this call'.
    CREATE INDEX IF NOT EXISTS idx_tool_event_call
      ON workspace.tool_event (call_event_id)
      WHERE call_event_id IS NOT NULL;

    -- 2. cost_event.run_outcome — S-LA-10 v2 join key, ships nullable in v1.
    ALTER TABLE workspace.cost_event
      ADD COLUMN IF NOT EXISTS run_outcome TEXT;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_tool_event_call;
    ALTER TABLE workspace.tool_event
      DROP COLUMN IF EXISTS call_event_id;
    ALTER TABLE workspace.cost_event
      DROP COLUMN IF EXISTS run_outcome;
  `);
};
