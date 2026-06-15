// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 1 — workspace.tool_event table.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §4 + §0.9 (mcp_server_name, tool_version, replay_of, tool_seq).
//
// One durable row per MCP tool invocation. Joins to cost_event + llm_call_event via run_id +
// (call_event_id added in migration 162). The accounting unit is the TOOL call — distinct from
// cost_event (per TURN, billing) and llm_call_event (per HTTP CALL, observability).
//
// Wire shape: producer = agent-worker batches tool_event rows per turn and HTTP-POSTs the batch
// to POST /v1/workspaces/:id/agents/:agentId/analytics/turn-detail (NOT NATS — operator decision
// 2026-05-31 to keep analytics off the messaging fabric); workspaces-api ingest controller writes
// rows directly within a single workspace-scoped transaction (RLS GUC bound via workspaceContext).
//
// Idempotency: event_id is UNIQUE — a retry POST silently dedupes via ON CONFLICT (event_id) DO
// NOTHING. The worker mints one event_id per tool call (UUID v4 generated at the emit site).
//
// RLS: per the established cost_event pattern (mig 060 lines 71-73): ENABLE + FORCE on
// workspace_id; isolation policy reads current_setting('app.current_workspace', true) with both
// USING and WITH CHECK clauses, so a request that doesn't bind the workspace context returns 0
// rows AND a cross-tenant insert is structurally blocked at the policy layer. The ingest
// controller wraps each batch in db.runInWorkspace({ workspaceId }) so the policy passes.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.tool_event (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id          UUID NOT NULL UNIQUE,             -- worker-emitted, dedup key
      ts                TIMESTAMPTZ NOT NULL DEFAULT now(),
      workspace_id      UUID NOT NULL
        REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      agent_id          UUID NOT NULL,                    -- control-plane agents.id
      session_id        UUID,                             -- runtime session id
      thread_id         TEXT,                             -- channel/thread for attribution
      run_id            UUID NOT NULL,                    -- joins to cost_event.run_id + llm_call_event.run_id
      turn_seq          SMALLINT NOT NULL,                -- nth turn within session
      tool_seq          SMALLINT NOT NULL,                -- nth tool within turn (§0.9 deep-dive)

      -- Tool identity + classification
      tool_name         TEXT NOT NULL,                    -- e.g. 'knowledge_search', 'slack.send_message'
      tool_class        TEXT NOT NULL,                    -- derived 'read'|'write'|'decide'|'meta'
      tool_source       TEXT NOT NULL,                    -- 'squad'|'connector'|'engine'|'fleet'|'oracle'
      tool_version      TEXT,                             -- connector schema version (§0.9)
      mcp_server_name   TEXT NOT NULL,                    -- 'mcp-agent-server'|'mcp-shell'|'mcp-skills' (§0.9)
      idempotency_key   TEXT,                             -- Phase-8 dedup key when applicable

      -- Annotations (forwarded verbatim from MCP tools/list response)
      readonly_hint     BOOLEAN NOT NULL,
      destructive_hint  BOOLEAN NOT NULL,
      idempotent_hint   BOOLEAN NOT NULL,
      openworld_hint    BOOLEAN NOT NULL,

      -- Timing
      decision_ms       INTEGER,                          -- model decision time (LLM request → tool_use parsed)
      exec_ms           INTEGER NOT NULL,                 -- MCP dispatch → result received

      -- Outcome
      ok                BOOLEAN NOT NULL,                 -- tool_result success
      schema_invalid    BOOLEAN NOT NULL DEFAULT FALSE,   -- Zod parseOrError failed at MCP boundary
      is_error          BOOLEAN NOT NULL DEFAULT FALSE,   -- result.isError === true
      error_code        TEXT,                             -- [<code>] prefix from MCP error tagging
      replay_of         UUID,                             -- self-heal retry of earlier tool event_id (§0.9)

      -- Size (bytes, NOT bodies — PII contract per ASK-LA-4)
      input_bytes       INTEGER NOT NULL,                 -- Buffer.byteLength of args JSON
      output_bytes      INTEGER NOT NULL,                 -- Buffer.byteLength of result content + structured
      structured        BOOLEAN NOT NULL DEFAULT FALSE,   -- result included structuredContent

      -- Provenance
      engine            TEXT NOT NULL,                    -- 'claude'|'codex'|'gemini'|'openai'
      model             TEXT NOT NULL,
      mode              TEXT NOT NULL CHECK (mode IN ('byok','managed','local')),
      source            TEXT NOT NULL DEFAULT 'worker'
    );

    -- Hot-path indexes
    CREATE INDEX IF NOT EXISTS idx_tool_event_ws_ts        ON workspace.tool_event (workspace_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_tool_event_agent_ts     ON workspace.tool_event (agent_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_tool_event_run          ON workspace.tool_event (run_id);
    CREATE INDEX IF NOT EXISTS idx_tool_event_tool_class   ON workspace.tool_event (tool_class, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_tool_event_tool_name    ON workspace.tool_event (tool_name, ts DESC);

    -- WS-ISO FORCE RLS — workspace_id is the only key; cross-tenant read/write structurally
    -- impossible. Pattern matches cost_event mig 060 lines 67-73 (USING + WITH CHECK both required
    -- per the rls-defense-in-depth doctrine — see [[feedback-rls-defense-in-depth]]).
    ALTER TABLE workspace.tool_event ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.tool_event FORCE  ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS tool_event_isolation ON workspace.tool_event;
    CREATE POLICY tool_event_isolation ON workspace.tool_event
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS tool_event_isolation ON workspace.tool_event;
    DROP TABLE IF EXISTS workspace.tool_event;
  `);
};
