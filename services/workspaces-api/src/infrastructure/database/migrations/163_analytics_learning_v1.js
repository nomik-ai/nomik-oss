// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 3.5 — learning-layer extension.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §0.9.C (learning extensions, added 2026-05-31).
//
// Closes the 6 most important learning gaps identified during deep audit of what the
// analytics layer can ACTUALLY teach the operator. Migration 162 added `run_outcome` as
// a placeholder; this migration starts using it AND adds 5 more columns that unlock
// previously-impossible queries. All zero-cost on the worker hot path — every value is
// already in scope at the emit site (§0.5 invariant preserved).
//
// What each column unlocks:
//
//   cost_event.run_outcome (already exists from mig 162, but check constraint added here)
//                          Operator question: "$ per SUCCESSFUL run?" The N. star metric.
//                          Worker maps turn_result.subtype → this enum at emit.
//
//   cost_event.feedback_polarity   (-1 = down, 0 = neutral, +1 = up)
//   cost_event.feedback_at         (when the polarity was recorded)
//                          Operator question: "Are users actually satisfied?" Set later
//                          by a /v1/cost-events/:id/feedback endpoint once the UI ships.
//                          NULL until populated; ALL existing analytics queries handle NULL.
//
//   cost_event.persona_version     INTEGER NULL
//                          Operator question: "Did my last persona edit regress anything?"
//                          Worker injects the agent's persona JSONB's persona_version field
//                          at turn time so the backoffice can correlate persona-edit timeline
//                          with cost/latency/cache regressions.
//
//   tool_event.input_args_shape_sha CHAR(16) NULL
//                          Operator question: "Which arg SHAPE patterns dominate this tool?"
//                          SHA-256 truncated to 16 hex chars of the args object's KEYS only
//                          (NEVER values). Lets us cluster "called Read with shape A vs B"
//                          without violating the bytes-only PII contract (§16 D-LA-2).
//
//   llm_call_event.reasoning_chars      INTEGER NULL
//   llm_call_event.reasoning_truncated  BOOLEAN NOT NULL DEFAULT FALSE
//                          Operator question: "How much is the model THINKING per turn?"
//                          When thinking_enabled, capture the text length of the reasoning
//                          (engine knows it already; no extra serialization).
//
//   llm_call_event.gap_ms_before_next_call INTEGER NULL
//                          Operator question: "Is the worker bottlenecked between calls?"
//                          Delta between this call's wall_clock_ended_at and the next call's
//                          wall_clock_started_at, computed by the worker at flush time when
//                          it has the full per-turn buffer.
//
// All columns nullable so historical rows + back-compat callers stay valid.

exports.up = async function (pool) {
  return pool.query(`
    -- cost_event additions
    ALTER TABLE workspace.cost_event
      ADD COLUMN IF NOT EXISTS feedback_polarity SMALLINT
        CHECK (feedback_polarity IS NULL OR feedback_polarity BETWEEN -1 AND 1),
      ADD COLUMN IF NOT EXISTS feedback_at      TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS persona_version  INTEGER
        CHECK (persona_version IS NULL OR persona_version >= 0);

    -- run_outcome already exists from migration 162 as TEXT NULL. Add the value
    -- check now that we have a fixed enum. Worker maps turn_result.subtype:
    --   success   → success
    --   error     → failed
    --   interrupt → interrupted
    --   max_tokens, max_turns, refusal, pause_turn → partial
    -- Anything else stays NULL (engines that don't yet thread the field).
    ALTER TABLE workspace.cost_event
      DROP CONSTRAINT IF EXISTS cost_event_run_outcome_check;
    ALTER TABLE workspace.cost_event
      ADD CONSTRAINT cost_event_run_outcome_check
        CHECK (run_outcome IS NULL OR run_outcome IN (
          'success','partial','failed','interrupted','tool_loop_max'
        ));

    -- Partial index for the feedback panel — only rows where the operator
    -- actually recorded a polarity matter. Tiny index until the UI ships.
    CREATE INDEX IF NOT EXISTS idx_cost_event_feedback
      ON workspace.cost_event (ts DESC)
      WHERE feedback_polarity IS NOT NULL;

    -- Partial index for cost-per-outcome — only rows the worker has marked
    -- participate, so the panel can skip the NULL-everywhere historical bulk.
    CREATE INDEX IF NOT EXISTS idx_cost_event_outcome
      ON workspace.cost_event (run_outcome, ts DESC)
      WHERE run_outcome IS NOT NULL;

    -- Persona-regression timeline index.
    CREATE INDEX IF NOT EXISTS idx_cost_event_persona_version
      ON workspace.cost_event (agent_id, persona_version, ts DESC)
      WHERE persona_version IS NOT NULL;

    -- tool_event additions
    ALTER TABLE workspace.tool_event
      ADD COLUMN IF NOT EXISTS input_args_shape_sha CHAR(16);

    CREATE INDEX IF NOT EXISTS idx_tool_event_args_shape
      ON workspace.tool_event (tool_name, input_args_shape_sha, ts DESC)
      WHERE input_args_shape_sha IS NOT NULL;

    -- llm_call_event additions
    ALTER TABLE workspace.llm_call_event
      ADD COLUMN IF NOT EXISTS reasoning_chars       INTEGER,
      ADD COLUMN IF NOT EXISTS reasoning_truncated   BOOLEAN NOT NULL DEFAULT FALSE,
      ADD COLUMN IF NOT EXISTS gap_ms_before_next_call INTEGER;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_cost_event_feedback;
    DROP INDEX IF EXISTS workspace.idx_cost_event_outcome;
    DROP INDEX IF EXISTS workspace.idx_cost_event_persona_version;
    DROP INDEX IF EXISTS workspace.idx_tool_event_args_shape;

    ALTER TABLE workspace.cost_event
      DROP CONSTRAINT IF EXISTS cost_event_run_outcome_check;

    ALTER TABLE workspace.cost_event
      DROP COLUMN IF EXISTS feedback_polarity,
      DROP COLUMN IF EXISTS feedback_at,
      DROP COLUMN IF EXISTS persona_version;

    ALTER TABLE workspace.tool_event
      DROP COLUMN IF EXISTS input_args_shape_sha;

    ALTER TABLE workspace.llm_call_event
      DROP COLUMN IF EXISTS reasoning_chars,
      DROP COLUMN IF EXISTS reasoning_truncated,
      DROP COLUMN IF EXISTS gap_ms_before_next_call;
  `);
};
