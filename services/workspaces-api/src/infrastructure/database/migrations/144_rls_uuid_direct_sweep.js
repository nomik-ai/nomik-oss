// 🟡 INFRASTRUCTURE LAYER — UUID-direct rewrite of remaining text-cast RLS policies.
//
// Completes the P0-2 sweep started in mig 143 (keystone: workspace_members + workspaces).
// Audit (2026-05-28 deep pass) found 83 text-cast policies; mig 140 + 143 covered 6
// (workspaces_select + 2 split + workspace_members's 4 + workspaces UPDATE/DELETE = 7,
// minus 1 already-UUID-direct in mig 140). This migration handles the remaining ~59:
//
//   ISOLATION (single ALL policy per table)     — 15 tables
//   QUAD (4 per-cmd policies on workspace_id)   — 7 tables (28 policies)
//   TRIPLE (3 per-cmd, no DELETE)               — 3 tables (9 policies)
//   SPECIAL (templates IS NULL/NOT NULL)        — 2 policies
//   BILLING                                     — 5 policies (incl. EXISTS subquery)
//
// Pattern: `(col)::text = current_setting('guc', true)` → `col = nullif(current_setting('guc', true), '')::uuid`.
//
// The migration uses helpers to construct SQL — 59 hand-coded DROP+CREATE blocks would
// be unmaintainable + a typo trap. Each helper emits the exact same shape as a manual
// statement; nothing dynamic at runtime (the SQL is built at startup, then executed once).

// Reusable predicates — the `nullif(...,'')::uuid` form is load-bearing: unset GUC
// returns ''; ''::uuid errors; nullif('','') → NULL → predicate is false (deny by default).
const WS_PRED = `workspace_id = nullif(current_setting('app.current_workspace', true), '')::uuid`;
const PRINCIPAL_PRED = `principal_id = nullif(current_setting('app.current_principal', true), '')::uuid`;

// Single ALL-command policy ('<table>_isolation' naming) — covers SELECT/INSERT/UPDATE/DELETE.
function isolationAll(table, policyName) {
  return `
    DROP POLICY IF EXISTS ${policyName} ON workspace.${table};
    CREATE POLICY ${policyName} ON workspace.${table} FOR ALL
      USING (${WS_PRED})
      WITH CHECK (${WS_PRED});
  `;
}

// Four per-command policies. `policyPrefix` is e.g. 'digest_run' or 'vault' (note the vault
// table is named vault_secrets but its policies are prefixed `vault_*`).
function quadPolicies(table, policyPrefix) {
  return `
    DROP POLICY IF EXISTS ${policyPrefix}_select ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_insert ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_update ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_delete ON workspace.${table};

    CREATE POLICY ${policyPrefix}_select ON workspace.${table} FOR SELECT
      USING (${WS_PRED});
    CREATE POLICY ${policyPrefix}_insert ON workspace.${table} FOR INSERT
      WITH CHECK (${WS_PRED});
    CREATE POLICY ${policyPrefix}_update ON workspace.${table} FOR UPDATE
      USING (${WS_PRED}) WITH CHECK (${WS_PRED});
    CREATE POLICY ${policyPrefix}_delete ON workspace.${table} FOR DELETE
      USING (${WS_PRED});
  `;
}

// Triple: SELECT/INSERT/UPDATE only (no DELETE — typical for append-only / non-deleteable rows).
function triplePolicies(table, policyPrefix) {
  return `
    DROP POLICY IF EXISTS ${policyPrefix}_select ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_insert ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_update ON workspace.${table};

    CREATE POLICY ${policyPrefix}_select ON workspace.${table} FOR SELECT
      USING (${WS_PRED});
    CREATE POLICY ${policyPrefix}_insert ON workspace.${table} FOR INSERT
      WITH CHECK (${WS_PRED});
    CREATE POLICY ${policyPrefix}_update ON workspace.${table} FOR UPDATE
      USING (${WS_PRED}) WITH CHECK (${WS_PRED});
  `;
}

// 15 isolation-style ALL policies.
const ISOLATION_TABLES = [
  ['action_approval', 'action_approval_isolation'],
  ['automation_rule', 'automation_rule_isolation'],
  ['call', 'call_isolation'],
  ['connector_binding', 'connector_binding_isolation'],
  ['cost_event', 'cost_event_isolation'],
  ['google_workspace_sync', 'google_workspace_sync_isolation'],
  ['voice_dnc', 'voice_dnc_isolation'],
  ['voice_number', 'voice_number_isolation'],
  ['workflow', 'workflow_isolation'],
  ['workflow_run', 'workflow_run_isolation'],
  ['workflow_step_run', 'workflow_step_run_isolation'],
  ['workflow_version', 'workflow_version_isolation'],
  ['workspace_audit_log', 'workspace_audit_log_isolation'],
  ['workspace_autonomy', 'workspace_autonomy_isolation'],
  ['workspace_cost_cap', 'workspace_cost_cap_isolation'],
];

// 7 quad-policy tables — note the vault_secrets table uses 'vault_<cmd>' as the policy prefix.
const QUAD_TABLES = [
  ['digest_run', 'digest_run'],
  ['invitation_tokens', 'invitation_tokens'],
  ['knowledge_item', 'knowledge_item'],
  ['notification', 'notification'],
  ['notification_pref', 'notification_pref'],
  ['vault_secrets', 'vault'],
  ['workspace_squads', 'workspace_squads'],
];

// 3 triple-policy tables (no DELETE).
const TRIPLE_TABLES = [
  ['knowledge_promotion', 'knowledge_promotion'],
  ['oracle_quota', 'oracle_quota'],
  ['member_context_model', 'member_context_model'],
];

exports.up = async function (pool) {
  const parts = [
    ...ISOLATION_TABLES.map(([table, name]) => isolationAll(table, name)),
    ...QUAD_TABLES.map(([table, prefix]) => quadPolicies(table, prefix)),
    ...TRIPLE_TABLES.map(([table, prefix]) => triplePolicies(table, prefix)),

    // ── SPECIAL: workspace.templates ────────────────────────────────────────
    // templates_write requires `workspace_id IS NOT NULL` (excludes global templates).
    // templates_select allows `workspace_id IS NULL` (global) OR matches current workspace.
    `
      DROP POLICY IF EXISTS templates_write  ON workspace.templates;
      DROP POLICY IF EXISTS templates_select ON workspace.templates;

      CREATE POLICY templates_write ON workspace.templates FOR ALL
        USING      ((workspace_id IS NOT NULL) AND ${WS_PRED})
        WITH CHECK ((workspace_id IS NOT NULL) AND ${WS_PRED});

      CREATE POLICY templates_select ON workspace.templates FOR SELECT
        USING ((workspace_id IS NULL) OR ${WS_PRED});
    `,

    // ── billing.subscription ────────────────────────────────────────────────
    // 5 policies: SELECT/INSERT/UPDATE/DELETE on workspace_id + an extra
    // `_select_by_principal` that lets an owner principal read their subscription via
    // the workspace_members EXISTS chain (the role::text='owner'::text cast is fine
    // because billing roles are varchar-typed — kept verbatim).
    `
      DROP POLICY IF EXISTS subscription_select               ON billing.subscription;
      DROP POLICY IF EXISTS subscription_select_by_principal  ON billing.subscription;
      DROP POLICY IF EXISTS subscription_insert               ON billing.subscription;
      DROP POLICY IF EXISTS subscription_update               ON billing.subscription;
      DROP POLICY IF EXISTS subscription_delete               ON billing.subscription;

      CREATE POLICY subscription_select ON billing.subscription FOR SELECT
        USING (${WS_PRED});

      CREATE POLICY subscription_select_by_principal ON billing.subscription FOR SELECT
        USING (EXISTS (
          SELECT 1 FROM workspace.workspace_members m
          WHERE m.workspace_id = subscription.workspace_id
            AND m.principal_id = nullif(current_setting('app.current_principal', true), '')::uuid
            AND m.role::text = 'owner'::text
        ));

      CREATE POLICY subscription_insert ON billing.subscription FOR INSERT
        WITH CHECK (${WS_PRED});

      CREATE POLICY subscription_update ON billing.subscription FOR UPDATE
        USING (${WS_PRED}) WITH CHECK (${WS_PRED});

      CREATE POLICY subscription_delete ON billing.subscription FOR DELETE
        USING (${WS_PRED});
    `,
  ];
  return pool.query(parts.join('\n'));
};

// Down: restore the prior text-cast form. Same helpers, different predicates.
const WS_PRED_OLD = `(workspace_id)::text = current_setting('app.current_workspace', true)`;
const PRINCIPAL_PRED_OLD = `(principal_id)::text = current_setting('app.current_principal', true)`;

function isolationAllOld(table, policyName) {
  return `
    DROP POLICY IF EXISTS ${policyName} ON workspace.${table};
    CREATE POLICY ${policyName} ON workspace.${table} FOR ALL
      USING (${WS_PRED_OLD}) WITH CHECK (${WS_PRED_OLD});
  `;
}

function quadPoliciesOld(table, policyPrefix) {
  return `
    DROP POLICY IF EXISTS ${policyPrefix}_select ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_insert ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_update ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_delete ON workspace.${table};
    CREATE POLICY ${policyPrefix}_select ON workspace.${table} FOR SELECT USING (${WS_PRED_OLD});
    CREATE POLICY ${policyPrefix}_insert ON workspace.${table} FOR INSERT WITH CHECK (${WS_PRED_OLD});
    CREATE POLICY ${policyPrefix}_update ON workspace.${table} FOR UPDATE USING (${WS_PRED_OLD}) WITH CHECK (${WS_PRED_OLD});
    CREATE POLICY ${policyPrefix}_delete ON workspace.${table} FOR DELETE USING (${WS_PRED_OLD});
  `;
}

function triplePoliciesOld(table, policyPrefix) {
  return `
    DROP POLICY IF EXISTS ${policyPrefix}_select ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_insert ON workspace.${table};
    DROP POLICY IF EXISTS ${policyPrefix}_update ON workspace.${table};
    CREATE POLICY ${policyPrefix}_select ON workspace.${table} FOR SELECT USING (${WS_PRED_OLD});
    CREATE POLICY ${policyPrefix}_insert ON workspace.${table} FOR INSERT WITH CHECK (${WS_PRED_OLD});
    CREATE POLICY ${policyPrefix}_update ON workspace.${table} FOR UPDATE USING (${WS_PRED_OLD}) WITH CHECK (${WS_PRED_OLD});
  `;
}

exports.down = async function (pool) {
  const parts = [
    ...ISOLATION_TABLES.map(([table, name]) => isolationAllOld(table, name)),
    ...QUAD_TABLES.map(([table, prefix]) => quadPoliciesOld(table, prefix)),
    ...TRIPLE_TABLES.map(([table, prefix]) => triplePoliciesOld(table, prefix)),
    `
      DROP POLICY IF EXISTS templates_write  ON workspace.templates;
      DROP POLICY IF EXISTS templates_select ON workspace.templates;
      CREATE POLICY templates_write ON workspace.templates FOR ALL
        USING      ((workspace_id IS NOT NULL) AND (${WS_PRED_OLD}))
        WITH CHECK ((workspace_id IS NOT NULL) AND (${WS_PRED_OLD}));
      CREATE POLICY templates_select ON workspace.templates FOR SELECT
        USING ((workspace_id IS NULL) OR (${WS_PRED_OLD}));
    `,
    `
      DROP POLICY IF EXISTS subscription_select               ON billing.subscription;
      DROP POLICY IF EXISTS subscription_select_by_principal  ON billing.subscription;
      DROP POLICY IF EXISTS subscription_insert               ON billing.subscription;
      DROP POLICY IF EXISTS subscription_update               ON billing.subscription;
      DROP POLICY IF EXISTS subscription_delete               ON billing.subscription;
      CREATE POLICY subscription_select ON billing.subscription FOR SELECT
        USING (${WS_PRED_OLD});
      CREATE POLICY subscription_select_by_principal ON billing.subscription FOR SELECT
        USING (EXISTS (
          SELECT 1 FROM workspace.workspace_members m
          WHERE m.workspace_id = subscription.workspace_id
            AND ${PRINCIPAL_PRED_OLD}
            AND m.role::text = 'owner'::text
        ));
      CREATE POLICY subscription_insert ON billing.subscription FOR INSERT
        WITH CHECK (${WS_PRED_OLD});
      CREATE POLICY subscription_update ON billing.subscription FOR UPDATE
        USING (${WS_PRED_OLD}) WITH CHECK (${WS_PRED_OLD});
      CREATE POLICY subscription_delete ON billing.subscription FOR DELETE
        USING (${WS_PRED_OLD});
    `,
  ];
  return pool.query(parts.join('\n'));
};
