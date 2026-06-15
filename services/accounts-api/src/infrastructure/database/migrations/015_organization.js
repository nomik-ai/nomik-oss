// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): the ORGANIZATION tier (IMPLEMENTATION-PLAN §109-110).
//
// An organization groups workspaces under one billing / rollup parent.
//
// 🔑 LOAD-BEARING INVARIANT (§113 / §176): the org is METADATA ONLY — `org_id` NEVER enters an RLS
// predicate or a NATS subject; NATS accounts + RLS scopes stay PER-WORKSPACE, so the workspace
// tenancy wall never weakens. The org therefore lives in the `identity` schema alongside principals
// (a cross-workspace identity concept) and is MEMBERSHIP-SCOPED at the query layer — it is NOT
// FORCE-RLS isolated (same posture as identity.principals; an org spans workspaces by design).
//
//   identity.organization         — the org entity (name, creator).
//   identity.organization_member  — who belongs (principal + role). The membership IS the access scope.
//
// Additive + idempotent + reversible. The workspaces.org_id FK + the solo-org backfill + the org-home
// roll-up reads + the tipping-point are later slices (workspaces-api owns the workspace link).

exports.up = async function (pool) {
  return pool.query(`
    CREATE SCHEMA IF NOT EXISTS identity;

    CREATE TABLE IF NOT EXISTS identity.organization (
      id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      name          TEXT NOT NULL,
      created_by_principal_id UUID REFERENCES identity.principals(id) ON DELETE SET NULL,
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE TABLE IF NOT EXISTS identity.organization_member (
      org_id        UUID NOT NULL REFERENCES identity.organization(id) ON DELETE CASCADE,
      principal_id  UUID NOT NULL REFERENCES identity.principals(id)   ON DELETE CASCADE,
      role          TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, principal_id)
    );

    -- Reverse lookup: "which orgs is this principal in?" — the membership-scoped list/get path.
    CREATE INDEX IF NOT EXISTS idx_org_member_principal ON identity.organization_member(principal_id);

    -- identity.principals has RLS keyed on app.current_principal, and accounts-api runs as the D50
    -- app role (agentworkspace_app, RLS-subject) WITHOUT principalContext — so a plain query can't
    -- map a userId → its human principal. This SECURITY DEFINER resolver (owned by the superuser →
    -- bypasses the principals RLS, like the member-directory fn mig 204) does exactly that one lookup,
    -- so the org repo can scope membership by principal_id. NULL when the user has no human principal.
    CREATE OR REPLACE FUNCTION identity.human_principal_for_user(p_user_id UUID)
      RETURNS UUID
      LANGUAGE sql
      STABLE
      SECURITY DEFINER
      SET search_path = identity, pg_temp
    AS $fn$
      SELECT id FROM identity.principals WHERE user_id = p_user_id AND type = 'human' LIMIT 1;
    $fn$;

    -- Role-guarded EXECUTE grant (the role exists only post-bootstrap; idempotent).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT EXECUTE ON FUNCTION identity.human_principal_for_user(UUID) TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP FUNCTION IF EXISTS identity.human_principal_for_user(UUID);
    DROP TABLE IF EXISTS identity.organization_member;
    DROP TABLE IF EXISTS identity.organization;
  `);
};
