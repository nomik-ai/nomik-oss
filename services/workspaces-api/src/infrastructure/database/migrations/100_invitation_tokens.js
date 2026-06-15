// 🟡 INFRASTRUCTURE LAYER — NEXT-3 Surface 4: invite-by-email-token table.
//
// Background: the previous `addMember` flow required the invitee's email to
// already exist in `auth.users` and 404'd otherwise. That blocks the natural
// onboarding path (admin invites a future colleague who hasn't signed up yet).
// This migration adds the token store that lets `addMember` instead persist a
// pending invitation + dispatch a token-bearing email, which the invitee uses
// at `${APP_URL}/invites/:token` to accept (signing up if needed).
//
// Per POST-ROUND-2-NEXT.md NEXT-3 Surface 4 + PRODUCT-USER-JOURNEYS.md
// §invite-new-collaborator + D7 (workspace_members) + D16 (typed-confirm not
// needed for accept — invite issuance is the consent moment).
//
// Schema choices:
//   - `token` PK (TEXT) — caller-generated URL-safe base64url(32 bytes) ≈ 43
//     chars. PRIMARY KEY in the lookup hot path (GET /v1/invites/:token).
//   - `(workspace_id, lower(email)) UNIQUE WHERE accepted_at IS NULL` —
//     at most ONE pending invite per (workspace, email). Re-issuing replaces
//     via DELETE-then-INSERT in the use case (cheaper than upsert + token
//     rotation semantics + lets us emit a fresh email).
//   - `expires_at` default 7 days from creation; check on read.
//   - `accepted_at` + `accepted_by_principal_id` NULL until accepted.
//
// RLS: workspace-scoped only (matches every other table in the schema). The
// authenticated accept path resolves the token's workspace via SECURITY DEFINER
// lookup, validates `caller.email == invite.email` in TS code, then binds the
// workspace GUC via `runInWorkspace(workspaceId)` before the
// mark-accepted UPDATE — so the UPDATE hits RLS correctly. The unauthenticated
// GET /v1/invites/:token path uses the SECURITY DEFINER lookup function to
// return minimal invite details without a GUC context.

exports.up = async function (pool) {
  return pool.query(`
    CREATE TABLE IF NOT EXISTS workspace.invitation_tokens (
      token                       TEXT PRIMARY KEY,
      workspace_id                UUID NOT NULL REFERENCES workspace.workspaces(id) ON DELETE CASCADE,
      email                       TEXT NOT NULL,
      role                        TEXT NOT NULL
                                    CHECK (role IN ('owner', 'admin', 'member')),
      invited_by_principal_id     UUID NOT NULL REFERENCES identity.principals(id) ON DELETE RESTRICT,
      expires_at                  TIMESTAMPTZ NOT NULL DEFAULT (now() + INTERVAL '7 days'),
      accepted_at                 TIMESTAMPTZ,
      accepted_by_principal_id    UUID REFERENCES identity.principals(id) ON DELETE SET NULL,
      created_at                  TIMESTAMPTZ NOT NULL DEFAULT now()
    );

    CREATE UNIQUE INDEX IF NOT EXISTS uniq_invitation_pending_per_ws_email
      ON workspace.invitation_tokens (workspace_id, lower(email))
      WHERE accepted_at IS NULL;

    CREATE INDEX IF NOT EXISTS idx_invitation_tokens_ws
      ON workspace.invitation_tokens (workspace_id);

    -- Public lookup helper. SECURITY DEFINER so the GET /v1/invites/:token
    -- endpoint can resolve a token without a GUC context (the caller hasn't
    -- proven workspace membership yet — that's the whole point). Returns
    -- minimal fields the accept page renders (workspace name + role +
    -- invitee email + expires_at). Does NOT return the token row itself.
    CREATE OR REPLACE FUNCTION workspace.invitation_token_lookup(p_token TEXT)
      RETURNS TABLE (
        workspace_id    UUID,
        workspace_name  TEXT,
        email           TEXT,
        role            TEXT,
        expires_at      TIMESTAMPTZ,
        accepted_at     TIMESTAMPTZ
      )
      LANGUAGE sql
      SECURITY DEFINER
      STABLE
      AS $$
        SELECT
          i.workspace_id,
          w.name,
          i.email,
          i.role,
          i.expires_at,
          i.accepted_at
        FROM workspace.invitation_tokens i
        JOIN workspace.workspaces w ON w.id = i.workspace_id
        WHERE i.token = p_token
        LIMIT 1;
      $$;

    REVOKE ALL ON FUNCTION workspace.invitation_token_lookup(TEXT) FROM PUBLIC;
    GRANT  EXECUTE ON FUNCTION workspace.invitation_token_lookup(TEXT) TO agentworkspace_app;

    ALTER TABLE workspace.invitation_tokens ENABLE ROW LEVEL SECURITY;

    -- Workspace-scoped: admins listing pending invites + create/update/delete
    -- all run under the workspace context (workspaces-api binds via
    -- workspaceContext middleware on the workspace-scoped routes). The accept
    -- path's UPDATE also runs under workspace GUC after the controller resolves
    -- the workspace via SECURITY DEFINER lookup + validates email match in TS.
    DROP POLICY IF EXISTS invitation_tokens_select ON workspace.invitation_tokens;
    DROP POLICY IF EXISTS invitation_tokens_insert ON workspace.invitation_tokens;
    DROP POLICY IF EXISTS invitation_tokens_update ON workspace.invitation_tokens;
    DROP POLICY IF EXISTS invitation_tokens_delete ON workspace.invitation_tokens;

    CREATE POLICY invitation_tokens_select ON workspace.invitation_tokens FOR SELECT
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY invitation_tokens_insert ON workspace.invitation_tokens FOR INSERT
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY invitation_tokens_update ON workspace.invitation_tokens FOR UPDATE
      USING (workspace_id::text = current_setting('app.current_workspace', true))
      WITH CHECK (workspace_id::text = current_setting('app.current_workspace', true));

    CREATE POLICY invitation_tokens_delete ON workspace.invitation_tokens FOR DELETE
      USING (workspace_id::text = current_setting('app.current_workspace', true));

    ALTER TABLE workspace.invitation_tokens FORCE ROW LEVEL SECURITY;
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    ALTER TABLE workspace.invitation_tokens NO FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS invitation_tokens_select ON workspace.invitation_tokens;
    DROP POLICY IF EXISTS invitation_tokens_insert ON workspace.invitation_tokens;
    DROP POLICY IF EXISTS invitation_tokens_update ON workspace.invitation_tokens;
    DROP POLICY IF EXISTS invitation_tokens_delete ON workspace.invitation_tokens;
    DROP FUNCTION IF EXISTS workspace.invitation_token_lookup(TEXT);
    DROP INDEX  IF EXISTS workspace.idx_invitation_tokens_ws;
    DROP INDEX  IF EXISTS workspace.uniq_invitation_pending_per_ws_email;
    DROP TABLE  IF EXISTS workspace.invitation_tokens;
  `);
};
