// 🟡 INFRASTRUCTURE LAYER - WS-WORKFLOWS Phase 0: workflow primitive schema.
//
// Four tables form the workflow primitive (see docs/specs/WS-WORKFLOWS-platform.md):
//
//   workspace.workflow            One row per named workflow. Mutates on edit;
//                                 `current_version` points at the latest editable.
//   workspace.workflow_version    Immutable spec snapshot per version. Runs
//                                 reference (workflow_id, version) — never the
//                                 mutable workflow row.
//   workspace.workflow_run        One row per execution. State machine:
//                                 pending → running → {success|failed|gated|
//                                 timed_out|budget_exceeded|cancelled}.
//   workspace.workflow_step_run   One row per (run, step, attempt) — the audit
//                                 log + the replay source for crash-recovery.
//
// Locked decisions enforced at schema layer:
//   D-WF-4 visibility = 'private' only (v1 — CHECK constraint blocks 'template'
//          and 'public' until the marketplace ships in v2).
//   D-WF-2 durability ∈ {'standard','long_running'} — runtime dispatches; the
//          'long_running' arm throws NotImplementedError until Temporal lands.
//   D-WF-5 PG owns spec + run state. NATS owns live step-transition events
//          (step run rows are the durable mirror).
//   D50 / WS-ISO: FORCE RLS on all four tables, predicate keyed on
//          current_setting('app.current_workspace', true) — same pattern as
//          automation_rule (081) so a misrouted broker delivery still can't
//          read cross-tenant rows.
//   rls_tester GRANT is inline (no separate back-fill needed — pattern from
//          110_notification_grants and 111).
//
// Cascade on workspace delete — workflows die with their workspace.

exports.up = async function (pool) {
  return pool.query(`
    -- ── workspace.workflow ────────────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS workspace.workflow (
      id                  TEXT PRIMARY KEY,                                  -- 'wf_<uuid>'
      workspace_id        UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      name                TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
      description         TEXT,
      current_version     INTEGER NOT NULL DEFAULT 1 CHECK (current_version >= 1),
      visibility          TEXT NOT NULL DEFAULT 'private'
                            CHECK (visibility IN ('private')),                -- D-WF-4: v1 only
      durability          TEXT NOT NULL DEFAULT 'standard'
                            CHECK (durability IN ('standard','long_running')), -- D-WF-2
      trigger_kind        TEXT NOT NULL
                            CHECK (trigger_kind IN ('manual','webhook','schedule','internal','agent_invoked')),
      trigger_config      JSONB NOT NULL DEFAULT '{}'::jsonb,
      author_kind         TEXT NOT NULL CHECK (author_kind IN ('agent','human')),
      author_id           TEXT NOT NULL,                                     -- userId or agentId (text, kind discriminator)
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      archived_at         TIMESTAMPTZ
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_ws_active
      ON workspace.workflow (workspace_id) WHERE archived_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_workflow_ws_trigger_kind
      ON workspace.workflow (workspace_id, trigger_kind) WHERE archived_at IS NULL;

    -- ── workspace.workflow_version ───────────────────────────────────────
    CREATE TABLE IF NOT EXISTS workspace.workflow_version (
      workflow_id         TEXT NOT NULL REFERENCES workspace.workflow(id) ON DELETE CASCADE,
      version             INTEGER NOT NULL CHECK (version >= 1),
      workspace_id        UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      spec                JSONB NOT NULL,                                     -- the full canonical spec
      spec_hash           TEXT NOT NULL,                                     -- sha256(spec) — dedupe + replay verify
      created_by          TEXT NOT NULL,                                     -- userId or agentId
      created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (workflow_id, version)
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_version_ws
      ON workspace.workflow_version (workspace_id, workflow_id, version DESC);

    -- ── workspace.workflow_run ───────────────────────────────────────────
    CREATE TABLE IF NOT EXISTS workspace.workflow_run (
      id                  TEXT PRIMARY KEY,                                  -- 'wfr_<uuid>'
      workspace_id        UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      workflow_id         TEXT NOT NULL REFERENCES workspace.workflow(id) ON DELETE CASCADE,
      version             INTEGER NOT NULL,
      status              TEXT NOT NULL DEFAULT 'pending'
                            CHECK (status IN (
                              'pending','running','success','failed',
                              'gated','timed_out','budget_exceeded','cancelled'
                            )),
      trigger_source      TEXT NOT NULL,                                     -- 'manual:userId' | 'webhook:stripe.x' | 'agent:agentId'
      trigger_payload     JSONB,
      inputs              JSONB NOT NULL DEFAULT '{}'::jsonb,
      outputs             JSONB,
      current_step_id     TEXT,                                              -- updated as the runner advances
      cost_usd_cents      INTEGER NOT NULL DEFAULT 0 CHECK (cost_usd_cents >= 0),
      started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at        TIMESTAMPTZ,
      error               JSONB,                                             -- { step_id, message, stack? }
      FOREIGN KEY (workflow_id, version) REFERENCES workspace.workflow_version (workflow_id, version)
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_run_ws_started
      ON workspace.workflow_run (workspace_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_workflow_run_ws_status_live
      ON workspace.workflow_run (workspace_id, status)
      WHERE status IN ('pending','running','gated');
    CREATE INDEX IF NOT EXISTS idx_workflow_run_wf_started
      ON workspace.workflow_run (workflow_id, started_at DESC);

    -- ── workspace.workflow_step_run ──────────────────────────────────────
    CREATE TABLE IF NOT EXISTS workspace.workflow_step_run (
      id                  BIGSERIAL PRIMARY KEY,
      workspace_id        UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      run_id              TEXT NOT NULL REFERENCES workspace.workflow_run(id) ON DELETE CASCADE,
      step_id             TEXT NOT NULL,
      attempt             INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
      kind                TEXT NOT NULL CHECK (kind IN (
                            'connector_action','agent_task','board_task','approval',
                            'wait','branch','parallel','sub_workflow','transform','emit_event'
                          )),
      status              TEXT NOT NULL CHECK (status IN ('running','success','failed','skipped','gated')),
      inputs              JSONB,
      output              JSONB,
      error               JSONB,
      started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at        TIMESTAMPTZ,
      cost_usd_cents      INTEGER NOT NULL DEFAULT 0 CHECK (cost_usd_cents >= 0)
    );

    CREATE INDEX IF NOT EXISTS idx_workflow_step_run_run
      ON workspace.workflow_step_run (run_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_step_run_ws_kind
      ON workspace.workflow_step_run (workspace_id, kind);

    -- ── RLS — FORCE on all four (D50: app role is NOSUPERUSER NOBYPASSRLS) ─
    ALTER TABLE workspace.workflow            ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow            FORCE  ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_version    ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_version    FORCE  ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_run        ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_run        FORCE  ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_step_run   ENABLE ROW LEVEL SECURITY;
    ALTER TABLE workspace.workflow_step_run   FORCE  ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS workflow_isolation            ON workspace.workflow;
    CREATE POLICY workflow_isolation ON workspace.workflow
      USING       (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK  (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS workflow_version_isolation    ON workspace.workflow_version;
    CREATE POLICY workflow_version_isolation ON workspace.workflow_version
      USING       (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK  (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS workflow_run_isolation        ON workspace.workflow_run;
    CREATE POLICY workflow_run_isolation ON workspace.workflow_run
      USING       (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK  (workspace_id::text = current_setting('app.current_workspace', true));

    DROP POLICY IF EXISTS workflow_step_run_isolation   ON workspace.workflow_step_run;
    CREATE POLICY workflow_step_run_isolation ON workspace.workflow_step_run
      USING       (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK  (workspace_id::text = current_setting('app.current_workspace', true));

    -- ── rls_tester GRANTs (inline — no separate back-fill, see 110/111) ───
    DO $wf_grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workflow            TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workflow_version    TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workflow_run        TO rls_tester';
        EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON workspace.workflow_step_run   TO rls_tester';
        EXECUTE 'GRANT USAGE, SELECT ON SEQUENCE workspace.workflow_step_run_id_seq    TO rls_tester';
      END IF;
    END
    $wf_grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS workflow_step_run_isolation ON workspace.workflow_step_run;
    DROP POLICY IF EXISTS workflow_run_isolation      ON workspace.workflow_run;
    DROP POLICY IF EXISTS workflow_version_isolation  ON workspace.workflow_version;
    DROP POLICY IF EXISTS workflow_isolation          ON workspace.workflow;
    DROP TABLE IF EXISTS workspace.workflow_step_run;
    DROP TABLE IF EXISTS workspace.workflow_run;
    DROP TABLE IF EXISTS workspace.workflow_version;
    DROP TABLE IF EXISTS workspace.workflow;
  `);
};
