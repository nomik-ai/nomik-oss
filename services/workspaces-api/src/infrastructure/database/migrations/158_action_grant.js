// APPROVAL-FLOW-REDESIGN — standing grants (verb-scoped).
//
// "Approve once, future calls pass through" — when an operator approves a
// gated action, the platform records a STANDING GRANT keyed on
// (workspace, agent, connector_kind, action_name, verb). Subsequent calls
// from the same agent for the same (kind, action, verb) tuple bypass the
// gate entirely (no hold, no fresh approval card).
//
// Scope decisions (locked 2026-05-31 by operator):
//   - TTL: never expire (`expires_at` NULL by default). Revoke explicitly
//     via `revoked_at` to terminate.
//   - Grant key: (workspace, requester, kind, action_name, verb). The verb
//     ("read", "send", "write", "admin") is the connector adapter's
//     classifyVerb(input) output — coarse enough that the operator's mental
//     model ("allow gmail SEND") matches the grant boundary.
//   - Reads bypass entirely (resolveRiskCategory returns null), so reads
//     don't need a grant — only writes/sends/admin do.
//
// Partial unique index enforces "at most one ACTIVE grant per scope" — a
// duplicate INSERT structurally fails 23505. Revoked rows are kept for
// audit (`revoked_at` + `revoke_reason`); a new grant on the same scope is
// allowed once the prior is revoked.

exports.up = async function (pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.action_grant (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      workspace_id    uuid NOT NULL,
      requester_id    text NOT NULL,
      connector_kind  text NOT NULL,
      action_name     text NOT NULL,
      verb            text NOT NULL,
      granted_at      timestamptz NOT NULL DEFAULT now(),
      granted_by      text NOT NULL,
      approval_id     text,
      expires_at      timestamptz,
      revoked_at      timestamptz,
      revoke_reason   text
    );
  `);

  // Partial unique: one active grant per (workspace, agent, kind, action, verb).
  // NOTE: the expires_at filter uses a literal NULL comparison only — Postgres
  // forbids volatile functions (now()) in index predicates. Expired-but-not-
  // revoked grants are filtered at query time in the repo's findActive().
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS action_grant_active_scope_uq
      ON workspace.action_grant (workspace_id, requester_id, connector_kind, action_name, verb)
      WHERE revoked_at IS NULL;
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS action_grant_lookup_ix
      ON workspace.action_grant (workspace_id, requester_id, connector_kind, action_name)
      WHERE revoked_at IS NULL;
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS action_grant_approval_ix
      ON workspace.action_grant (approval_id)
      WHERE approval_id IS NOT NULL;
  `);

  await pool.query(`ALTER TABLE workspace.action_grant ENABLE ROW LEVEL SECURITY;`);
  await pool.query(`ALTER TABLE workspace.action_grant FORCE ROW LEVEL SECURITY;`);
  await pool.query(`
    DROP POLICY IF EXISTS action_grant_tenant_isolation ON workspace.action_grant;
    CREATE POLICY action_grant_tenant_isolation ON workspace.action_grant
      USING (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid)
      WITH CHECK (workspace_id = NULLIF(current_setting('app.current_workspace', true), '')::uuid);
  `);

  await pool.query(`GRANT SELECT, INSERT, UPDATE ON workspace.action_grant TO agentworkspace_app;`);
};

exports.down = async function (pool) {
  await pool.query(`DROP TABLE IF EXISTS workspace.action_grant CASCADE;`);
};
