// 🟡 INFRASTRUCTURE LAYER — CONNECTOR-PRINCIPAL-BINDING §5.1 (P0).
//
// Adds the principal-scope dimension to workspace.connector_binding so an agent
// fetching "my email" reads the WAKER's mailbox, never another member's. Wholly
// ADDITIVE + back-compat: every existing row has bound_principal_id = NULL =
// workspace-scope (today's behaviour), and the column is inert until the
// ConnectionResolver (P2) reads it. No connector_action_audit TABLE is created —
// connector action dispatch is ALREADY audited via AUDIT_PRIMITIVES.CONNECTOR_ACTION
// (ConnectorsController.ts:1165); v1 extends that primitive's ctx JSONB with
// acting/bound principal in CODE, so no audit DDL is needed here.
//
// NOTE: the spec drafted this as migration 165; 165 was taken by
// 165_revert_force_rls_inbound_routing.js while the spec was being written, so
// this is 166. Migration numbers move under you in a busy repo — the runner
// auto-discovers by ordinal, so the only requirement is "next free number".

exports.up = async function (pool) {
  return pool.query(`
    -- 1. Principal-scope column. NULL = workspace-scope (shared). UUID = personal,
    --    only invokable on behalf of that identity.principals row. ON DELETE CASCADE
    --    fires on GDPR principal erase (NOT member-leave — that is a hand-coded
    --    sweep, different lifecycle event).
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS bound_principal_id UUID NULL
        REFERENCES identity.principals(id) ON DELETE CASCADE;
    COMMENT ON COLUMN workspace.connector_binding.bound_principal_id IS
      'NULL = workspace-scope (shared by every member). UUID = principal-scope (only invokable on behalf of this principal). Set at install from the ScopePolicy + state-token bindingScope. See docs/specs/CONNECTOR-PRINCIPAL-BINDING.md.';

    -- 2. Self-describing installer snapshot (routing_metadata was dropped in mig 113).
    --    Captured for BOTH scopes; copied into the CONNECTOR_ACTION audit ctx so the
    --    "whose binding / which provider account" fact survives principal erase, and
    --    a re-OAuth from a DIFFERENT provider account is a new consent event, not a
    --    silent token swap.
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS installed_for JSONB NULL;
    COMMENT ON COLUMN workspace.connector_binding.installed_for IS
      '{ principal:{id,email,displayName}, providerAccount:{identifier,capturedAt}, workspace:{id,name}, scope, consentCopyVersion, consentedToShare?, capturedAt }. NULL for legacy rows.';

    -- 3. Multi-account columns (a notaire holds personal + firm mailbox; an agency
    --    one Slack per client). Lets N personal bindings of one kind coexist.
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS label TEXT NULL;
    ALTER TABLE workspace.connector_binding
      ADD COLUMN IF NOT EXISTS is_default_for_principal BOOLEAN NOT NULL DEFAULT false;
    COMMENT ON COLUMN workspace.connector_binding.label IS
      'Account discriminator for a principal holding >1 binding of the same kind (Composio connected-account model). NULL = sole/first account.';

    -- 4. Replace the active unique index with native NULLS NOT DISTINCT (PG15+;
    --    server is PG16) — retires the COALESCE-sentinel idiom. Includes label so
    --    multiple personal accounts of one kind coexist, while two workspace rows
    --    (bound_principal_id NULL, label NULL) of the same (kind, auth_mode) remain
    --    forbidden (NULLS NOT DISTINCT treats the two NULLs as equal → today's invariant).
    DROP INDEX IF EXISTS workspace.uniq_connector_binding_active;
    CREATE UNIQUE INDEX uniq_connector_binding_active
      ON workspace.connector_binding (workspace_id, kind, auth_mode, bound_principal_id, label)
      NULLS NOT DISTINCT
      WHERE status = 'active';

    -- 5. At most one DEFAULT personal account per (principal, kind).
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_connector_default_per_principal_kind
      ON workspace.connector_binding (workspace_id, kind, bound_principal_id)
      WHERE status = 'active' AND bound_principal_id IS NOT NULL AND is_default_for_principal;

    -- 6. Lookup index for "list my personal connections".
    CREATE INDEX IF NOT EXISTS idx_connector_binding_principal
      ON workspace.connector_binding (bound_principal_id, status)
      WHERE bound_principal_id IS NOT NULL;

    -- 7. Vault FK for ATOMIC GDPR erase (D-CPB-16 B). vault_secrets had no link to
    --    connector_binding; without it, deleting a binding orphaned its vault row.
    --    Backfill is SELF-GUARDING: only sets binding_id where EXACTLY ONE binding
    --    in the workspace maps to the key_name (1:1). Ambiguous / unmatched rows
    --    stay NULL (the workspace-level CASCADE still covers them) — so this is safe
    --    even if credential-pooling exists, with no probe-abort needed.
    ALTER TABLE workspace.vault_secrets
      ADD COLUMN IF NOT EXISTS binding_id UUID NULL
        REFERENCES workspace.connector_binding(id) ON DELETE CASCADE;
    UPDATE workspace.vault_secrets v
       SET binding_id = b.id
      FROM workspace.connector_binding b
     WHERE b.workspace_id = v.workspace_id
       AND b.credentials_vault_ref = v.key_name
       AND (SELECT count(*) FROM workspace.connector_binding b2
             WHERE b2.workspace_id = v.workspace_id
               AND b2.credentials_vault_ref = v.key_name) = 1
       AND v.binding_id IS NULL;
    CREATE INDEX IF NOT EXISTS idx_vault_secrets_binding ON workspace.vault_secrets(binding_id)
      WHERE binding_id IS NOT NULL;

    -- RLS is unchanged — workspace_id remains the tenancy axis. Per-principal access
    -- enforcement is the application-layer ConnectionResolver PEP (§7.0), because
    -- workspace admins must still LIST (not invoke) member bindings (D-CPB-3).
  `);
};

exports.down = async function (pool) {
  // Reverse to the pre-spec posture: drop the vault FK + the principal columns and
  // restore the original (workspace_id, kind, auth_mode) active unique index.
  return pool.query(`
    DROP INDEX IF EXISTS workspace.idx_vault_secrets_binding;
    ALTER TABLE workspace.vault_secrets DROP COLUMN IF EXISTS binding_id;

    DROP INDEX IF EXISTS workspace.idx_connector_binding_principal;
    DROP INDEX IF EXISTS workspace.uniq_connector_default_per_principal_kind;
    DROP INDEX IF EXISTS workspace.uniq_connector_binding_active;
    CREATE UNIQUE INDEX uniq_connector_binding_active
      ON workspace.connector_binding (workspace_id, kind, auth_mode)
      WHERE status = 'active';

    ALTER TABLE workspace.connector_binding DROP COLUMN IF EXISTS is_default_for_principal;
    ALTER TABLE workspace.connector_binding DROP COLUMN IF EXISTS label;
    ALTER TABLE workspace.connector_binding DROP COLUMN IF EXISTS installed_for;
    ALTER TABLE workspace.connector_binding DROP COLUMN IF EXISTS bound_principal_id;
  `);
};
