// 🟡 INFRASTRUCTURE LAYER - TOOL-ECONOMICS Phase 1 — workspace.llm_call_event table.
//
// Spec: docs/specs/TOOL-ECONOMICS.md §16.2 + §0.9 (provider_request_id, provider_region,
// cache_blocks_marked, rate-limit headers, wall-clock timestamps, retry_is_inferred, iter,
// tokens_total, interrupted, finish_reason_raw, pricing_table_version, model_version_returned).
//
// One durable row per HTTP call to an LLM provider. Joins to cost_event (per-turn billing) and
// tool_event (per-tool invocation) via run_id. Distinct from cost_event because a single turn
// often contains 2-5 HTTP calls (multi-step tool use + streaming + silent retries) — claude.
// engine.ts already counts `apiCalls` per turn but discards every per-call detail at rollup.
//
// Wire shape: same HTTP ingest as tool_event (POST /v1/workspaces/:id/agents/:agentId/analytics/
// turn-detail). Worker batches per turn; one transaction writes all tool + llm_call rows.
//
// Idempotency: event_id UNIQUE → ON CONFLICT DO NOTHING silent dedupe.
//
// Retries: stored as SEPARATE rows linked via retry_of self-reference (per ASK-LA-2). Enables
// exact retry $ accounting + 'which retry succeeded' queries. retry_is_inferred flags D-LA-9
// SDK-internal retry heuristic detections vs directly observed worker-loop retries.
//
// RLS: same pattern as tool_event (mig 160) / cost_event (mig 060).

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.llm_call_event (
      id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      event_id               UUID NOT NULL UNIQUE,
      ts                     TIMESTAMPTZ NOT NULL DEFAULT now(),
      workspace_id           UUID NOT NULL
        REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      agent_id               UUID NOT NULL,
      session_id             UUID,
      thread_id              TEXT,
      run_id                 UUID NOT NULL,                    -- joins to cost_event + tool_event
      turn_seq               SMALLINT NOT NULL,                -- nth turn within session
      call_seq               SMALLINT NOT NULL,                -- nth HTTP call within turn
      iter                   SMALLINT NOT NULL,                -- engine multi-step loop iteration (§0.9, claude.engine.ts:503)

      -- Provider identity
      engine                 TEXT NOT NULL,                    -- 'claude'|'codex'|'gemini'|'openai'
      provider               TEXT NOT NULL,                    -- 'anthropic'|'openai'|'google'|'self-hosted'
      model                  TEXT NOT NULL,                    -- model REQUESTED
      model_version_returned TEXT,                             -- model the provider actually used (usage.model) — §0.9
      endpoint               TEXT NOT NULL,                    -- 'messages'|'chat.completions'|'generateContent'|'responses'
      mode                   TEXT NOT NULL CHECK (mode IN ('byok','managed','local')),
      provider_request_id    TEXT,                             -- anthropic-id / openai-request-id header (§0.9)
      provider_region        TEXT,                             -- x-region / x-served-by header (§0.9)

      -- Request shape (BYTES only — no body capture per ASK-LA-4)
      request_bytes          INTEGER NOT NULL,
      response_bytes         INTEGER NOT NULL,
      streamed               BOOLEAN NOT NULL,
      stream_chunks          INTEGER,                          -- SSE chunk count if streamed
      stream_aborted         BOOLEAN NOT NULL DEFAULT FALSE,

      -- Call parameters
      temperature            NUMERIC(4,3),
      top_p                  NUMERIC(4,3),
      max_tokens             INTEGER,
      thinking_enabled       BOOLEAN NOT NULL DEFAULT FALSE,
      thinking_budget_tokens INTEGER,
      tool_choice            TEXT,                             -- 'auto'|'required'|'<tool_name>'|null
      n_tools_offered        SMALLINT,                         -- eager catalog size at this call

      -- Prompt provenance
      prompt_sha             TEXT,                             -- ORACLE_PROMPT_LOCKED_SHA256 in use
      tools_catalog_sha      TEXT,                             -- sha256 of projected catalog (§0.9)
      cache_breakpoints      SMALLINT,                         -- 0..4 cache_control markers
      cache_blocks_marked    TEXT[],                           -- which blocks carried cache_control (§0.9)

      -- Tokens (per call) — mirror cost_event semantics
      tokens_input           INTEGER NOT NULL DEFAULT 0,
      tokens_output          INTEGER NOT NULL DEFAULT 0,
      tokens_reasoning       INTEGER NOT NULL DEFAULT 0,
      tokens_cache_read      INTEGER NOT NULL DEFAULT 0,
      tokens_cache_write     INTEGER NOT NULL DEFAULT 0,
      tokens_total           INTEGER NOT NULL DEFAULT 0,       -- cross-check sum field (§0.9)

      -- Timing
      latency_ms             INTEGER NOT NULL,                 -- request emit → response complete
      ttft_ms                INTEGER,                          -- streaming only
      wall_clock_started_at  TIMESTAMPTZ,                      -- exact call start (§0.9)
      wall_clock_ended_at    TIMESTAMPTZ,                      -- exact call end (§0.9)

      -- Outcome
      http_status            SMALLINT NOT NULL,
      finish_reason          TEXT,                             -- normalized: end_turn|tool_use|max_tokens|stop_sequence|safety|content_filter|error
      finish_reason_raw      TEXT,                             -- provider-raw (e.g. "stop", "tool_calls") (§0.9)
      api_error_class        TEXT CHECK (api_error_class IS NULL OR api_error_class IN (
        'rate_limit','overloaded','timeout','content_filter','invalid_request','auth','server_error','unknown'
      )),
      api_error_code         TEXT,
      api_error_message      TEXT,                             -- redacted, ≤256 chars

      -- Provider rate-limit headers (per-call observability, §0.9)
      rate_limit_requests_remaining      INTEGER,
      rate_limit_tokens_remaining        INTEGER,
      rate_limit_requests_reset_after_sec INTEGER,
      rate_limit_tokens_reset_after_sec  INTEGER,

      -- Retry chain (ASK-LA-2: separate rows linked via retry_of)
      retried                BOOLEAN NOT NULL DEFAULT FALSE,
      retry_of               UUID,                             -- previous call event_id this retries
      retry_reason           TEXT,
      retry_is_inferred      BOOLEAN NOT NULL DEFAULT FALSE,   -- D-LA-9 SDK-internal vs observed (§0.9)

      -- Cost (per call, computed at emit time per ASK-LA-1)
      cost_usd               NUMERIC(12,6) NOT NULL DEFAULT 0,
      pricing_table_version  TEXT,                             -- pricing tables SHA/date (§0.9)

      -- Meta
      cap_state              TEXT,
      interrupted            BOOLEAN NOT NULL DEFAULT FALSE,   -- barge-in interrupt (§0.9)
      source                 TEXT NOT NULL DEFAULT 'worker'
    );

    -- Hot-path indexes
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_ws_ts        ON workspace.llm_call_event (workspace_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_agent_ts     ON workspace.llm_call_event (agent_id, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_run          ON workspace.llm_call_event (run_id);
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_model        ON workspace.llm_call_event (model, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_provider     ON workspace.llm_call_event (provider, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_error
      ON workspace.llm_call_event (api_error_class, ts DESC)
      WHERE api_error_class IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_prompt_sha
      ON workspace.llm_call_event (prompt_sha, ts DESC)
      WHERE prompt_sha IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_llm_call_event_finish
      ON workspace.llm_call_event (finish_reason, ts DESC)
      WHERE finish_reason IS NOT NULL;

    -- WS-ISO FORCE RLS — same pattern as tool_event (mig 160) / cost_event (mig 060).
    ALTER TABLE workspace.llm_call_event ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.llm_call_event FORCE  ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS llm_call_event_isolation ON workspace.llm_call_event;
    CREATE POLICY llm_call_event_isolation ON workspace.llm_call_event
      USING      (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS llm_call_event_isolation ON workspace.llm_call_event;
    DROP TABLE IF EXISTS workspace.llm_call_event;
  `);
};
