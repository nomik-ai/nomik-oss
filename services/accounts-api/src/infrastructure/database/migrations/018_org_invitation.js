// 🟡 INFRASTRUCTURE LAYER — next-UX P5 (M4): pending-token ORG invites (completes member-invites).
//
// addMemberByEmail (the lean invite) only handles EXISTING users. To invite someone without an account
// yet, mint a pending token-bearing invitation they accept once they've signed up. Mirrors the workspace
// invitation_tokens flow (workspaces-api mig 100): a public lookup renders the accept prompt, an
// authenticated accept (caller's email must match) joins them.
//
// Lives in `identity` alongside the org tables — NO RLS (membership-scoped at the query layer like
// identity.organization; the unguessable token IS the capability for the public lookup, and minting is
// owner/admin-gated in the controller). `org_id` stays metadata only (§176). Additive + reversible.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS identity.organization_invitation (
      token        TEXT PRIMARY KEY,
      org_id       UUID NOT NULL REFERENCES identity.organization(id) ON DELETE CASCADE,
      email        TEXT NOT NULL,
      role         TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner','admin','member')),
      invited_by_principal_id UUID REFERENCES identity.principals(id) ON DELETE SET NULL,
      expires_at   TIMESTAMPTZ NOT NULL,
      accepted_at  TIMESTAMPTZ,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    -- At most ONE pending (unaccepted) invite per (org, email); re-inviting replaces it (repo deletes first).
    CREATE UNIQUE INDEX IF NOT EXISTS uniq_org_invite_pending
      ON identity.organization_invitation (org_id, lower(email)) WHERE accepted_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_org_invite_org ON identity.organization_invitation (org_id);

    -- Role-guarded grant (the app role exists only post-bootstrap; idempotent).
    DO $grants$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON identity.organization_invitation TO agentworkspace_app;
      END IF;
    END
    $grants$;
  `);
};

exports.down = async function (pool) {
  return pool.query(`DROP TABLE IF EXISTS identity.organization_invitation;`);
};
