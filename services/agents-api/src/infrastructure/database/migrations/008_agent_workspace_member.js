// 🟡 INFRASTRUCTURE LAYER - WS6 Phase 2: agent principals as workspace members.
//
// Today: identity.principals (type='agent') exists for every agent (migration
// 004 + 007), but agents are NEVER inserted into workspace.workspace_members.
// That means @nomik/platform/authz's requireRole() — which gates every
// /v1/workspaces/:id/* HTTP route — implicitly rejects any agent JWT, because
// it queries workspace_members by principal_id and finds nothing.
//
// WS6 Phase 2 (the in-container MCP knowledge tools call workspaces-api over
// HTTP) needs the agent to be authenticated as itself, not impersonating the
// human. So the agent must hold a workspace_members(role='member') row for
// its agent.workspace_id. Implicit membership: an agent is a member of its
// owning workspace by construction; the row makes that explicit so the
// existing authz pipeline accepts it without special-casing.
//
// Two halves, both idempotent:
//   1. BACKFILL — for every (agent, principal) pair already in the DB, insert
//      a workspace_members row if missing.
//   2. TRIGGER — for every future agent insert, the principal-mirror trigger
//      (migration 004) creates the identity.principals row; this trigger
//      reacts to THAT and inserts the workspace_members row. Two-step chain
//      keeps each trigger's responsibility narrow.
//
// Why 'member' and not a new 'agent' role: ROLE_RANK in platform/authz is
// member < admin < owner. Agents do agent things (knowledge.search/write,
// agent.start/stop/wake) — all 'free' or 'member' minRole in the capability
// registry. 'admin'/'owner' is reserved for human governance (member.invite,
// billing.manage, knowledge.promote). Re-using 'member' avoids a parallel
// role hierarchy + keeps requireRole's ROLE_RANK comparison correct.
//
// RLS context: workspace_members is FORCE RLS'd (migration 007 of workspaces-api).
// Both INSERT paths run under superuser context (migrations bypass RLS), so the
// WITH CHECK policy doesn't block. Per-request reads come back through normal
// workspaceContext middleware.

exports.up = async function (pool) {
  return pool.query(`
    -- 1. BACKFILL: every existing agent gets a workspace_members row for
    --    its agent.workspace_id (where the agent's principal isn't already
    --    a member of that workspace).
    INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
    SELECT a.workspace_id, p.id, 'member'
      FROM agents a
      JOIN identity.principals p ON p.agent_id = a.id
     WHERE a.workspace_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
           FROM workspace.workspace_members m
          WHERE m.workspace_id = a.workspace_id
            AND m.principal_id = p.id
       );

    -- 2. TRIGGER: future agent inserts (via agents-api or runtime-api
    --    self-grow) get their workspace_members row automatically.
    --    Fires AFTER INSERT on agents; reads the principal id via the
    --    principal-mirror that migration 004's trigger already inserted
    --    (the same AFTER INSERT order — both run on commit). Idempotent
    --    via ON CONFLICT DO NOTHING.
    CREATE OR REPLACE FUNCTION agent_workspace_member_mirror() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.workspace_id IS NULL THEN
        RETURN NEW;
      END IF;
      INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
      SELECT NEW.workspace_id, p.id, 'member'
        FROM identity.principals p
       WHERE p.agent_id = NEW.id
      ON CONFLICT (workspace_id, principal_id) DO NOTHING;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS agent_workspace_member_mirror_trigger ON agents;
    CREATE TRIGGER agent_workspace_member_mirror_trigger
      AFTER INSERT ON agents
      FOR EACH ROW EXECUTE FUNCTION agent_workspace_member_mirror();

    -- 3. The principal-mirror trigger from migration 004 fires AFTER INSERT on
    --    agents and creates the identity.principals row. If that trigger fires
    --    AFTER ours (Postgres orders triggers alphabetically by name), our
    --    INSERT above would find no principal row. Defensive: also fire on
    --    INSERT INTO identity.principals so a principal-first creation path
    --    still wires up the membership.
    CREATE OR REPLACE FUNCTION principal_workspace_member_mirror() RETURNS TRIGGER AS $$
    BEGIN
      IF NEW.type <> 'agent' OR NEW.agent_id IS NULL THEN
        RETURN NEW;
      END IF;
      INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
      SELECT a.workspace_id, NEW.id, 'member'
        FROM agents a
       WHERE a.id = NEW.agent_id
         AND a.workspace_id IS NOT NULL
      ON CONFLICT (workspace_id, principal_id) DO NOTHING;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS principal_workspace_member_mirror_trigger ON identity.principals;
    CREATE TRIGGER principal_workspace_member_mirror_trigger
      AFTER INSERT ON identity.principals
      FOR EACH ROW EXECUTE FUNCTION principal_workspace_member_mirror();
  `);
};

exports.down = async function (pool) {
  return pool.query(`
    DROP TRIGGER IF EXISTS principal_workspace_member_mirror_trigger ON identity.principals;
    DROP TRIGGER IF EXISTS agent_workspace_member_mirror_trigger ON agents;
    DROP FUNCTION IF EXISTS principal_workspace_member_mirror;
    DROP FUNCTION IF EXISTS agent_workspace_member_mirror;
    -- Don't delete the backfilled workspace_members rows on down — they're
    -- correct data regardless of whether the trigger exists. Operator can
    -- DELETE manually if a true rollback is needed.
  `);
};
