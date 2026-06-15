// 🟡 INFRASTRUCTURE LAYER - WS3 step 1: cost_event ledger.
//
// One durable row per agent turn — the per-turn cost truth that WS9 reads
// via GET /api/usage (display-only per D2: seats + BYO-key, no metering).
// Replaces $AGENT_MEMORY/metrics.json (lifetime-only, per-agent rollup that
// gets blown away on container recreate); the ledger is durable + per-turn +
// per-workspace + per-model so every dashboard / digest / cap query lives off
// the same SQL truth.
//
// Wire shape: producer = agent-worker emits a `cost.recorded.<workspaceId>`
// JetStream event matching @nomik/platform/events CostRecordedSchema; the
// workspaces-api cost module subscribes + inserts. NO `POST /internal/cost`
// route — NATS-only per locked decision (WS3 §215). Camel-case on the wire,
// snake_case in this DB row (the consumer maps).
//
// Idempotency: a NATS redelivery (after a consumer crash) must not double-
// count. Natural key = (agent_id, session_id, ts, thread_id) per spec §8
// "Cost event lost". UNIQUE INDEX enforces it. `event_id` (uuid from the
// emitting worker) is the wire-shape primary id — also UNIQUE.
//
// RLS: per WS-ISO pattern (workspace_quotas, member_context_prefs, autonomy)
// — ENABLE + FORCE on workspace_id, isolation policy reads current_workspace.
// Reads/writes that don't bind the workspace context return zero rows.
// The cost consumer wraps each insert in db.runInWorkspace({workspaceId}) so
// the policy passes; cross-tenant insert is structurally impossible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.cost_event (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id        UUID NOT NULL UNIQUE,              -- the worker's per-turn id (the wire shape's payload.eventId)
      ts              TIMESTAMPTZ NOT NULL DEFAULT now(),
      workspace_id    UUID NOT NULL
        REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      agent_id        UUID NOT NULL,                     -- control-plane agents.id (cross-DB app-link per WS-ISO PR2)
      session_id      UUID,                              -- runtime session id
      thread_id       TEXT,                              -- channel/thread for attribution
      squad_id        TEXT,                              -- optional, for squad rollup (deferred — Q-WS3-5)
      engine          TEXT NOT NULL,                     -- 'claude'|'codex'|'gemini'|'openai'(local)
      model           TEXT NOT NULL,
      mode            TEXT NOT NULL CHECK (mode IN ('byok','managed','local')),
      tokens_input    INTEGER NOT NULL DEFAULT 0,
      tokens_output   INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning INTEGER NOT NULL DEFAULT 0,
      cost_usd        NUMERIC(12,6) NOT NULL DEFAULT 0,  -- provider cost; 0 for local/unknown (priced=false)
      priced          BOOLEAN NOT NULL DEFAULT TRUE,
      cap_state       TEXT,                              -- 'ok'|'soft'|'hard' at record-time (step 4 sets this)
      source          TEXT NOT NULL DEFAULT 'worker'
    );

    -- Idempotency natural key per WS3 §8 "Cost event lost" — a NATS redelivery
    -- can re-emit the same (agent, session, ts, thread) tuple; the UNIQUE
    -- constraint makes the insert ON CONFLICT DO NOTHING a no-op. event_id is
    -- the wire-shape id and ALSO unique (a worker bug producing two distinct
    -- event_ids for the same turn is caught by the natural key — bug ledger).
    CREATE UNIQUE INDEX IF NOT EXISTS uq_cost_event_natural
      ON workspace.cost_event (agent_id, COALESCE(session_id, '00000000-0000-0000-0000-000000000000'::uuid), ts, COALESCE(thread_id, ''));

    -- Hot-path indexes for the rollup (GET /api/usage) + per-workspace cap
    -- evaluation (Step 4). model index supports groupBy=model.
    CREATE INDEX IF NOT EXISTS idx_cost_event_ws_ts ON workspace.cost_event (workspace_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_cost_event_agent_ts ON workspace.cost_event (agent_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_cost_event_model ON workspace.cost_event (model);

    -- WS-ISO FORCE RLS — workspace_id is the only key; cross-tenant
    -- read/write is structurally impossible at the DB layer.
    ALTER TABLE workspace.cost_event ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.cost_event FORCE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS cost_event_isolation ON workspace.cost_event;
    CREATE POLICY cost_event_isolation ON workspace.cost_event
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS cost_event_isolation ON workspace.cost_event;
    DROP TABLE IF EXISTS workspace.cost_event;
  `);
};
