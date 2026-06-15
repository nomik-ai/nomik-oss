// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): link workspaces to organizations (IMPLEMENTATION-PLAN §110).
//
// Adds workspace.workspaces.org_id → identity.organization (the rollup parent) and backfills a SOLO
// ORG per existing TEAM workspace (named after the workspace, owned by the workspace's owner principal).
//
// 🔑 INVARIANT (§176): org_id is METADATA ONLY — it is NOT added to any RLS policy and NOT used in any
// NATS subject (scripts/security/assert-org-id-metadata-only.mjs enforces this). The workspace tenancy
// fence stays workspace_id-based; the org wall never weakens. ON DELETE RESTRICT: an org can't be
// dropped while it still parents a workspace.
//
// 🔑 CROSS-SCHEMA: org_id references identity.organization (accounts-api's schema, same DB). The deploy
// + CI migration order is accounts-api-FIRST (migrate-all.sh / ci.yml lines 605-606), so the table
// exists here. Personal spaces are NOT org-grouped (they're private homes) → excluded from the backfill.
//
// Additive + idempotent + reversible (the down drops the column/fn/index; backfilled orgs are a
// one-way data migration and are left in place).

exports.up = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.workspaces
      ADD COLUMN IF NOT EXISTS org_id UUID REFERENCES identity.organization(id) ON DELETE RESTRICT;

    -- org → its workspaces (the org-home roll-up reads filter WHERE org_id = $org). NOT an RLS column.
    CREATE INDEX IF NOT EXISTS idx_workspaces_org ON workspace.workspaces(org_id) WHERE org_id IS NOT NULL;

    -- Idempotent solo-org ensurer: create (once) a solo org named after the workspace, owned by the
    -- workspace's owner principal, and link it. Returns the (existing or new) org_id; NULL for a
    -- personal space (not org-grouped). Plain function — the migration + tests call it as the superuser
    -- (bypasses the identity/workspace RLS); the create-workspace path can adopt it (with a SECURITY
    -- DEFINER wrapper + app-role grant) for new workspaces in a later slice.
    CREATE OR REPLACE FUNCTION workspace.ensure_solo_org(p_workspace_id UUID)
      RETURNS UUID
      LANGUAGE plpgsql
    AS $fn$
    DECLARE
      v_org_id          UUID;
      v_name            TEXT;
      v_owner_user      UUID;
      v_kind            TEXT;
      v_owner_principal UUID;
    BEGIN
      SELECT org_id, name, owner_id, kind INTO v_org_id, v_name, v_owner_user, v_kind
        FROM workspace.workspaces WHERE id = p_workspace_id;
      IF NOT FOUND THEN RETURN NULL; END IF;
      IF v_kind = 'personal' THEN RETURN NULL; END IF;        -- private homes aren't org-grouped
      IF v_org_id IS NOT NULL THEN RETURN v_org_id; END IF;   -- already linked → idempotent

      SELECT id INTO v_owner_principal
        FROM identity.principals WHERE user_id = v_owner_user AND type = 'human' LIMIT 1;

      INSERT INTO identity.organization (name, created_by_principal_id)
        VALUES (COALESCE(v_name, 'Organization'), v_owner_principal)
        RETURNING id INTO v_org_id;
      IF v_owner_principal IS NOT NULL THEN
        INSERT INTO identity.organization_member (org_id, principal_id, role)
          VALUES (v_org_id, v_owner_principal, 'owner') ON CONFLICT DO NOTHING;
      END IF;
      UPDATE workspace.workspaces SET org_id = v_org_id WHERE id = p_workspace_id;
      RETURN v_org_id;
    END
    $fn$;

    -- Backfill every existing NON-personal workspace to its solo org.
    DO $backfill$
    DECLARE w UUID;
    BEGIN
      FOR w IN SELECT id FROM workspace.workspaces
                WHERE org_id IS NULL AND COALESCE(kind, '') <> 'personal' LOOP
        PERFORM workspace.ensure_solo_org(w);
      END LOOP;
    END
    $backfill$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS workspace.ensure_solo_org(UUID);
    DROP INDEX IF EXISTS workspace.idx_workspaces_org;
    ALTER TABLE workspace.workspaces DROP COLUMN IF EXISTS org_id;
  `);
};
