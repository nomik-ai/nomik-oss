// 🟡 INFRASTRUCTURE LAYER — RLS Phase A on the 3 cross-workspace tables (P0-1 follow-up).
//
// Mig 142 deferred these because they don't have a workspace_id column and the queries
// reading them weren't guaranteed to bind a workspace context. A deeper audit (2026-05-28)
// confirmed:
//   - team.teams + team.team_members: routes mount with `principalContext` so
//     `app.current_principal` IS bound on every read. Safe to ENABLE+FORCE today with
//     a principal-based policy. ZERO code changes needed.
//   - identity.principals: ENABLE only (no FORCE). The app role still owns the table
//     and bypasses RLS until D50 demotes it. Adding ENABLE today is defense-in-depth
//     against future demotion + makes the cross-WS reads visible to the catalog so
//     we can audit them later. FORCE waits for D50 + SECURITY DEFINER helpers on:
//       - packages/platform/src/authz/index.ts:68,84 (signup + WS upgrade)
//       - services/runtime-api/.../upgradeAuth.ts:84
//       - services/workspaces-api/.../upgradeAuth.ts:55
//       - services/runtime-api/.../AgentJwtMinter.ts:108
//       - services/runtime-api/.../NatsAgentMessagingGateway.ts:335 (seedHumansFromDb,
//         the boot-time global scan)
//       - services/accounts-api/.../PostgresPrincipalRepository.ts:24,38,58,77 (D45 me/context-default)
//
// The teams policies use `current_setting('app.current_principal', true)` because teams
// are per-user, NOT per-workspace (verified — neither team.teams nor team.team_members
// has a workspace_id column).

const PRINCIPAL_PRED = `nullif(current_setting('app.current_principal', true), '')::uuid`;

exports.up = async function (pool) {
  return pool.query(`
    -- ── identity.principals ─────────────────────────────────────────────────
    -- ENABLE only (no FORCE). The 7 cross-workspace reads (signup, WS upgrade,
    -- principal ensure, JWT mint, boot-time seed) keep working via owner-bypass
    -- until D50 demotes the app role. Adds the policy catalog entry so we
    -- have visibility + can flip FORCE later as a one-line migration.
    ALTER TABLE identity.principals ENABLE ROW LEVEL SECURITY;

    -- Self-read OR co-membership (any workspace this principal also belongs to).
    -- The double-membership pattern lets ANY workspace member see other members
    -- of THEIR workspaces — matches workspace.workspace_members's intent.
    CREATE POLICY principals_select ON identity.principals FOR SELECT
      USING (
        id = ${PRINCIPAL_PRED}
        OR EXISTS (
          SELECT 1
          FROM workspace.workspace_members m_self
          JOIN workspace.workspace_members m_other
            ON m_other.workspace_id = m_self.workspace_id
          WHERE m_self.principal_id = ${PRINCIPAL_PRED}
            AND m_other.principal_id = identity.principals.id
        )
      );

    -- INSERT is open: signup + ensureHumanPrincipal + OracleSeeder ALL create
    -- principals before any workspace context exists. The auth layer is the
    -- real gate; RLS just keeps the row catalog-visible.
    CREATE POLICY principals_insert ON identity.principals FOR INSERT
      WITH CHECK (true);

    -- UPDATE: only your own row (covers D45 /me/context-default).
    CREATE POLICY principals_update ON identity.principals FOR UPDATE
      USING      (id = ${PRINCIPAL_PRED})
      WITH CHECK (id = ${PRINCIPAL_PRED});

    -- DELETE: never allowed via app role. Principals are deleted by FK cascade
    -- (auth.users / agent.agents drop → principal drops). Belt-and-braces.
    CREATE POLICY principals_delete ON identity.principals FOR DELETE
      USING (false);

    -- ── team.teams ──────────────────────────────────────────────────────────
    -- Teams are per-principal (no workspace_id column). Owner OR member can read;
    -- only owner can write. ENABLE+FORCE today: all team routes use principalContext.
    ALTER TABLE team.teams ENABLE ROW LEVEL SECURITY;
    ALTER TABLE team.teams FORCE  ROW LEVEL SECURITY;

    CREATE POLICY teams_select ON team.teams FOR SELECT
      USING (
        owner_id = ${PRINCIPAL_PRED}
        OR id IN (
          SELECT team_id FROM team.team_members
          WHERE user_id = ${PRINCIPAL_PRED}
        )
      );

    CREATE POLICY teams_insert ON team.teams FOR INSERT
      WITH CHECK (owner_id = ${PRINCIPAL_PRED});

    CREATE POLICY teams_update ON team.teams FOR UPDATE
      USING      (owner_id = ${PRINCIPAL_PRED})
      WITH CHECK (owner_id = ${PRINCIPAL_PRED});

    CREATE POLICY teams_delete ON team.teams FOR DELETE
      USING (owner_id = ${PRINCIPAL_PRED});

    -- ── team.team_members ──────────────────────────────────────────────────
    -- Membership rows: the user themselves can see their own membership row;
    -- a team owner can see all their team's memberships. Writes go through
    -- the owner.
    ALTER TABLE team.team_members ENABLE ROW LEVEL SECURITY;
    ALTER TABLE team.team_members FORCE  ROW LEVEL SECURITY;

    CREATE POLICY team_members_select ON team.team_members FOR SELECT
      USING (
        user_id = ${PRINCIPAL_PRED}
        OR team_id IN (
          SELECT id FROM team.teams WHERE owner_id = ${PRINCIPAL_PRED}
        )
      );

    CREATE POLICY team_members_write ON team.team_members FOR ALL
      USING (
        team_id IN (
          SELECT id FROM team.teams WHERE owner_id = ${PRINCIPAL_PRED}
        )
      )
      WITH CHECK (
        team_id IN (
          SELECT id FROM team.teams WHERE owner_id = ${PRINCIPAL_PRED}
        )
      );
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP POLICY IF EXISTS team_members_write  ON team.team_members;
    DROP POLICY IF EXISTS team_members_select ON team.team_members;
    ALTER TABLE team.team_members NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE team.team_members DISABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS teams_delete ON team.teams;
    DROP POLICY IF EXISTS teams_update ON team.teams;
    DROP POLICY IF EXISTS teams_insert ON team.teams;
    DROP POLICY IF EXISTS teams_select ON team.teams;
    ALTER TABLE team.teams NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE team.teams DISABLE ROW LEVEL SECURITY;

    DROP POLICY IF EXISTS principals_delete ON identity.principals;
    DROP POLICY IF EXISTS principals_update ON identity.principals;
    DROP POLICY IF EXISTS principals_insert ON identity.principals;
    DROP POLICY IF EXISTS principals_select ON identity.principals;
    ALTER TABLE identity.principals DISABLE ROW LEVEL SECURITY;
  `);
};
