#!/usr/bin/env node
// WS-ISO cross-tenant negative test — proves Row-Level Security denies any
// cross-workspace read/write AT THE DATABASE (D6 acceptance). Three roles:
//   super  (postgres)        — seeds/tears down test data (bypasses RLS).
//   tester (rls_tester)      — a non-owner; RLS applies → cross-tenant denied.
//   owner  (agentworkspace)  — the app's own role; proves FORCE (no owner bypass)
//                              on workspace.workspaces with no context set.
// Self-contained: seeds two workspaces A/B + an agent each, asserts, cleans up.
//
// Usage: pnpm --filter @nomik/platform run test:isolation
// Env: SUPERUSER_DATABASE_URL, OWNER_DATABASE_URL, PGHOST/PGPORT for the test role.

import pg from 'pg';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;
const OWNER_URL = process.env.OWNER_DATABASE_URL || `postgresql://agentworkspace_app:postgres@${HOST}:${PORT}/${DB}`;
const TEST_ROLE = 'rls_tester';
const TEST_ROLE_PW = 'rls_tester_pw';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const AGENT_A = 'a1111111-1111-1111-1111-111111111111';
const AGENT_B = 'a2222222-2222-2222-2222-222222222222';
const SBX_A = 'b1111111-1111-1111-1111-111111111111';
const SBX_B = 'b2222222-2222-2222-2222-222222222222';
const SESS_A = 'c1111111-1111-1111-1111-111111111111';
const SESS_B = 'c2222222-2222-2222-2222-222222222222';

let failures = 0;
function check(name, cond) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`);
    failures++;
  }
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // ── setup (superuser bypasses RLS) ───────────────────────────────────────────
  const u = await su.query(`SELECT id FROM auth.users LIMIT 1`);
  if (u.rows.length === 0) throw new Error('no users to own the test workspaces');
  const ownerId = u.rows[0].id;

  // The AFTER INSERT trigger `seed_oracle_quota` (migration 103) runs
  // SECURITY DEFINER as the migration owner (agentworkspace_app under CI's
  // D50 setup — NOT bypassrls), so it's subject to FORCE RLS on
  // workspace.oracle_quota. The insert policy requires
  // `workspace_id = current_setting('app.current_workspace')`. Bind the GUC
  // per-workspace so the trigger insert succeeds; do them one at a time so
  // each trigger fire matches its own NEW.id. Production workspaces-api sets
  // the same GUC in its create path.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [A]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'rls-test-A',$2)
     ON CONFLICT (id) DO NOTHING`,
    [A, ownerId]
  );
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [B]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id) VALUES ($1,'rls-test-B',$2)
     ON CONFLICT (id) DO NOTHING`,
    [B, ownerId]
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);
  await su.query(
    `INSERT INTO agent.agents (id, name, owner_id, workspace_id) VALUES ($1,'agent-A',$3,$5),($2,'agent-B',$4,$6)
     ON CONFLICT (id) DO NOTHING`,
    [AGENT_A, AGENT_B, ownerId, ownerId, A, B]
  );
  // sandboxes + sessions (FORCEd RLS via runtime-api migration 006); vault secrets
  // (FORCEd via workspaces-api migration 008); workspace_members (ENABLEd-not-FORCEd
  // by design — authz infra the workspaces SELECT policy reads — still gated for
  // non-owner roles, which is what rls_tester is).
  await su.query(
    `INSERT INTO sandbox.sandboxes (id, agent_id, workspace_id, status, configuration)
     VALUES ($1,$3,$5,'running','{}'::jsonb),($2,$4,$6,'running','{}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [SBX_A, SBX_B, AGENT_A, AGENT_B, A, B]
  );
  // sandbox_sessions: id, sandbox_id, agent_id, status are NOT NULL; workspace_id
  // is the RLS key (added by migration 004); configuration was relaxed to nullable
  // in migration 003. agent_id (legacy NOT NULL) is reused from the seeded agents.
  await su.query(
    `INSERT INTO sandbox.sandbox_sessions (id, sandbox_id, agent_id, workspace_id, status)
     VALUES ($1,$3,$5,$7,'active'),($2,$4,$6,$8,'active')
     ON CONFLICT (id) DO NOTHING`,
    [SESS_A, SESS_B, SBX_A, SBX_B, AGENT_A, AGENT_B, A, B]
  );
  await su.query(
    `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext)
     VALUES ($1,'OPENAI_API_KEY','ct-A'),($2,'OPENAI_API_KEY','ct-B')
     ON CONFLICT (workspace_id, key_name) DO NOTHING`,
    [A, B]
  );
  // workspace_members rows for the seeded user-as-principal so we can prove
  // cross-tenant denial on this table too. Look up (or create) the principal first.
  const p = await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     SELECT 'human', id, display_name FROM auth.users WHERE id = $1
     ON CONFLICT (user_id) DO UPDATE SET user_id = EXCLUDED.user_id RETURNING id`,
    [ownerId]
  );
  const principalId = p.rows[0].id;
  await su.query(
    `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role)
     VALUES ($1,$3,'owner'),($2,$3,'owner')
     ON CONFLICT (workspace_id, principal_id) DO NOTHING`,
    [A, B, principalId]
  );
  await su.query(
    `GRANT USAGE ON SCHEMA agent, workspace, sandbox TO ${TEST_ROLE};
     GRANT SELECT, INSERT, UPDATE, DELETE ON
       agent.agents,
       workspace.workspaces,
       workspace.workspace_members,
       workspace.vault_secrets,
       sandbox.sandboxes,
       sandbox.sandbox_sessions
     TO ${TEST_ROLE}`
  );

  // ── FORCE proof: the app's own owner role is subject to RLS on every FORCEd
  // tenant table when no workspace context is set (the regression catcher for
  // FORCE→ENABLE on any migration). The expected manifest is asserted against
  // dynamic discovery from pg_class — drift either way is a CI failure:
  //   • a new tenant table joins FORCE without test coverage  → update manifest
  //   • a table is silently dropped from FORCE                → fix the migration
  const EXPECTED_FORCED = new Set([
    'agent.agents',
    'workspace.workspaces',
    // FIX-2 P0-1: workspace_members joined FORCE in migration 090. Before this
    // commit the table was ENABLEd-not-FORCEd by design (the workspaces_select
    // policy reads it via EXISTS under principal context), but the app role
    // owns the table and silently bypassed RLS — so `count(*)` returned the
    // GLOBAL member count, breaking the max_seats quota. The 090 migration
    // replaces the catch-all policy with per-command policies that also allow
    // principal-context SELECTs (own memberships), so the EXISTS subquery in
    // workspaces_select still resolves while writes stay workspace-scoped.
    'workspace.workspace_members',
    'workspace.vault_secrets',
    // WS6 — knowledge: per-workspace memory/learnings/skills/standards.
    'workspace.knowledge_item',
    'workspace.knowledge_promotion',
    // Parallel-session tenant tables discovered alongside (not WS6's — added
    // here to clear the discovery diff in this commit; their owning sessions
    // can take ownership in their respective tests).
    'workspace.member_context_model',
    'workspace.workspace_autonomy',
    'workspace.workspace_squads',
    // WS8 (notifications) — added by a parallel commit between my pushes.
    'workspace.notification',
    'workspace.notification_pref',
    // WS8 polish — digest run dedupe ledger (migration 055).
    'workspace.digest_run',
    // WS11 §4 — audit log + decisions ledger (migration 070).
    'workspace.workspace_audit_log',
    // WS3 — cost ledger + per-workspace cap (migrations 060/061).
    'workspace.cost_event',
    'workspace.workspace_cost_cap',
    // WS4 Phase 1 — connector bindings + automation rules (migrations 080/081).
    'workspace.connector_binding',
    'workspace.automation_rule',
    // NEXT-3 Surface 4 — invite-by-email-token flow (migration 100).
    'workspace.invitation_tokens',
    // ORACLE-UNIFICATION — per-workspace Nomik token quota (migration 103). Same
    // FORCE pattern as cost_cap; the AFTER INSERT seed trigger binds the
    // app.current_workspace GUC for the duration of the insert.
    'workspace.oracle_quota',
    // WS-RUNTIME templates — backend-served catalog of squad + single-agent
    // templates (migration 104). FORCEd so workspace-scoped rows stay
    // tenant-isolated; system templates (workspace_id IS NULL) are seeded
    // out-of-process with a superuser-only policy carve-out.
    'workspace.templates',
    'sandbox.sandboxes',
    'sandbox.sandbox_sessions',
    // Persona change ledger (agents-api migration ~014). FORCE-RLS'd via the
    // workspace_for_agent resolver path; the per-row policy joins to agents.
    'agent.persona_change_log',
    // Automation runner — execution log of fired automation rules (workspaces-api
    // migration 084 era). Workspace-isolated; policy casts the GUC to ::uuid.
    'workspace.automation_execution',
    // Inbound webhook receiver — durable audit log per workspace (workspaces-api
    // migration ~090 era). Policy casts the GUC to ::uuid; retention worker
    // prunes via system-wide DELETE (see auditRetention.ts; D50 implications).
    'workspace.connector_audit_log',
    // WS-WORKFLOWS — workflow + versions + run + step_run (migration 120).
    // All four FORCE-isolated per workspace; the workflow_run + step_run
    // tables stream live progress to the executor.
    'workspace.workflow',
    'workspace.workflow_version',
    'workspace.workflow_run',
    'workspace.workflow_step_run',
    // Parallel-session additions — discovered alongside in current commit.
    // ACTION-APPROVAL-GATE — pending action approvals (migration era 130s).
    'workspace.action_approval',
    // Hire-request aggregate — runtime-api migration 009 (FORCE RLS on
    // sandbox.hire_requests; per-workspace policies on every command).
    'sandbox.hire_requests',
    // WS5 voice — outbound calls + DNC list + number directory + inbound
    // routing index. Inbound-routing tables are non-secret routing metadata
    // but the FORCE flag rides on the workspace schema for consistency;
    // GRANT to rls_tester is suppressed in EXCLUDE_TABLES of the
    // grants-hygiene gate (intentional, per migration 127/137 comments).
    'workspace.call',
    'workspace.voice_dnc',
    'workspace.voice_inbound_routing',
    'workspace.voice_number',
    'workspace.whatsapp_inbound_routing',
    // WS-CONNECTORS google-workspace integration — per-workspace user sync.
    'workspace.google_workspace_sync',
    // ACTION-GRANTS — standing mandates + their debit/dispatch ledgers
    // (migrations 158/179; grants-hygiene covered by 195).
    'workspace.action_grant',
    'workspace.grant_debit',
    'workspace.grant_dispatch',
    // TOOL-ECONOMICS — per-workspace tool + LLM call event ledgers
    // (migrations 160/161).
    'workspace.tool_event',
    'workspace.llm_call_event',
    // Recipes catalog (migration 171).
    'workspace.recipes',
    // WS-WORKFLOWS round 2 — webhook/NATS triggers + run idempotency ledger.
    'workspace.workflow_trigger',
    'workspace.workflow_run_idem',
    // B1 Records plane (migration 196; rls_tester grants in 198) — object_type
    // registry + hybrid-JSONB rows + typed links + timeline events + views.
    'workspace.object_type',
    'workspace.record',
    'workspace.record_link',
    'workspace.record_event',
    'workspace.record_view',
    // next-ux P2/P3 — connector proposals + the real-time cost dashboard rollup
    // (migrations 203-209). NOTE: workspace.goal + workspace.board_task were
    // DROPPED by the records-plane cutover (§6.7/§6.8 — goals + board tasks are
    // now workspace.record rows), so they no longer appear in discovery.
    'workspace.connector_proposal',
    'workspace.cost_rollup',
    // next-ux P4 — external-agents gateway registry (migration 211). Parallel-
    // session table discovered by this gate (verified live: FORCE + the standard
    // workspace-GUC isolation policy); added per the manifest's own doctrine —
    // the owning session can deepen coverage in its lane.
    'workspace.external_agent',
    // ─── Manifest sync (2026-06-13) — tables that joined FORCE since the last
    // update, discovered by this gate. Each verified live: FORCE-RLS + a tenant
    // (or principal) isolation policy that yields 0 rows with no context. Their
    // owning sessions can deepen coverage in their own lanes.
    //   • Context graph (B0/F2, migrations 229+) — the bi-temporal graph + its
    //     resolution / comprehension / provenance tables + the record↔context join.
    'workspace.context',
    'workspace.context_comprehension',
    'workspace.context_distilled_body',
    'workspace.context_domain_type',
    'workspace.context_dossier',
    'workspace.context_edge',
    'workspace.context_grant',
    'workspace.context_household',
    'workspace.context_needs_snapshot',
    'workspace.context_relation_override',
    'workspace.context_sweep_run',
    'workspace.record_contexts',
    //   • Agenda/calendar mirror (migration 231).
    'workspace.calendar_event',
    'workspace.calendar_source',
    //   • Goal-spine metric readings.
    'workspace.goal_metric_reading',
    //   • Entitlements/config — feature flag + per-plan module config.
    'workspace.feature_flag',
    'workspace.module_config',
    //   • Invoicing gapless number sequence (migration 263).
    'workspace.number_sequence',
    //   • identity.principals — FORCE-RLS'd with a PRINCIPAL-scoped policy (self +
    //     co-members of shared workspaces; agents-api migration 004 era). Isolates
    //     on app.current_principal (not the workspace GUC) but still yields 0 rows
    //     with no context, so it belongs in the FORCE manifest.
    'identity.principals',
  ]);
  const owner = new pg.Client({ connectionString: OWNER_URL });
  await owner.connect();
  try {
    // Use a valid-shaped never-matching UUID to mean "no context". Two RLS
    // policies (workspace.automation_execution, workspace.connector_audit_log)
    // cast the GUC to ::uuid; empty string and NULL (which Postgres coerces
    // to '') both throw `invalid input syntax for type uuid: ""`. A bogus
    // UUID casts cleanly and matches nothing. Same effect: 0 rows visible.
    await owner.query(`SELECT set_config('app.current_workspace', '00000000-0000-0000-0000-000000000000', false)`);
    await owner.query(`SELECT set_config('app.current_principal', '00000000-0000-0000-0000-000000000000', false)`);
    const { rows: discovered } = await owner.query(`
      SELECT n.nspname || '.' || c.relname AS tbl
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'r' AND c.relforcerowsecurity
        AND n.nspname IN ('agent','workspace','sandbox','identity','auth')
      ORDER BY tbl
    `);
    const discoveredSet = new Set(discovered.map((r) => r.tbl));
    // `workspace.templates` + `workspace.recipes` have a hybrid policy by design:
    // rows with `workspace_id IS NULL` are SYSTEM catalog entries (templates seeded
    // out-of-process; the recipe/skill catalog) and are visible to every tenant.
    // Their select policy admits `workspace_id IS NULL OR workspace_id = GUC`, so the
    // strict "no context → 0 rows" assertion would falsely fire on the shared
    // catalog. Exclude them from the count check; the manifest-shape check below
    // still verifies the FORCE flag is set on the table (and the policy keeps
    // workspace-scoped rows tenant-isolated).
    const SYSTEM_VISIBLE = new Set(['workspace.templates', 'workspace.recipes']);
    for (const tbl of discoveredSet) {
      if (SYSTEM_VISIBLE.has(tbl)) continue;
      const r = await owner.query(`SELECT count(*)::int n FROM ${tbl}`);
      check(`owner role + no context → 0 rows on ${tbl} (FORCE)`, r.rows[0].n === 0);
    }
    const missing = [...EXPECTED_FORCED].filter((t) => !discoveredSet.has(t));
    const unexpected = [...discoveredSet].filter((t) => !EXPECTED_FORCED.has(t));
    check(
      `FORCE manifest matches discovery (missing: ${missing.join(',') || 'none'}; new: ${unexpected.join(',') || 'none'})`,
      missing.length === 0 && unexpected.length === 0
    );
  } finally {
    await owner.end();
  }

  // ── isolation assertions (non-owner role — RLS applies) ──────────────────────
  const t = new pg.Client({ host: HOST, port: PORT, database: DB, user: TEST_ROLE, password: TEST_ROLE_PW });
  await t.connect();
  try {
    // See rationale above (owner block) — bogus-valid UUID, not '' or NULL.
    await t.query(`SELECT set_config('app.current_workspace', '00000000-0000-0000-0000-000000000000', false)`);
    await t.query(`SELECT set_config('app.current_principal', '00000000-0000-0000-0000-000000000000', false)`);
    let r = await t.query(`SELECT count(*)::int n FROM agent.agents`);
    check('no context → 0 agents visible', r.rows[0].n === 0);
    r = await t.query(`SELECT count(*)::int n FROM workspace.workspaces`);
    check('no context → 0 workspaces visible', r.rows[0].n === 0);

    await t.query(`SELECT set_config('app.current_workspace',$1,false)`, [A]);
    r = await t.query(`SELECT id FROM agent.agents`);
    check('ctx A → sees exactly agent-A', r.rows.length === 1 && r.rows[0].id === AGENT_A);
    r = await t.query(`SELECT id FROM workspace.workspaces`);
    check('ctx A → sees exactly workspace A', r.rows.length === 1 && r.rows[0].id === A);

    r = await t.query(`SELECT count(*)::int n FROM agent.agents WHERE id = $1`, [AGENT_B]);
    check('ctx A → cannot read agent-B (cross-tenant read denied)', r.rows[0].n === 0);

    let writeBlocked = false;
    try {
      await t.query(
        `INSERT INTO agent.agents (id, name, owner_id, workspace_id)
         VALUES ('a3333333-3333-3333-3333-333333333333','evil',$1,$2)`,
        [ownerId, B]
      );
    } catch {
      writeBlocked = true;
    }
    check('ctx A → cannot INSERT into workspace B (WITH CHECK denied)', writeBlocked);

    r = await t.query(`UPDATE agent.agents SET name='pwned' WHERE id = $1`, [AGENT_B]);
    check('ctx A → UPDATE of agent-B affects 0 rows (cross-tenant write denied)', r.rowCount === 0);

    r = await t.query(`DELETE FROM agent.agents WHERE id = $1`, [AGENT_B]);
    check('ctx A → DELETE of agent-B affects 0 rows (cross-tenant delete denied)', r.rowCount === 0);

    // workspace.workspaces — FORCEd per-command policies (PR3b). SELECT proven
    // above; UPDATE/DELETE require ctx = workspace id (cross-tenant denied).
    r = await t.query(`UPDATE workspace.workspaces SET name='hijacked' WHERE id = $1`, [B]);
    check('ctx A → UPDATE of workspace B affects 0 rows', r.rowCount === 0);
    r = await t.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [B]);
    check('ctx A → DELETE of workspace B affects 0 rows', r.rowCount === 0);

    // sandbox.sandboxes — FORCEd RLS (runtime-api migration 006). Full 4-op set.
    r = await t.query(`SELECT id FROM sandbox.sandboxes`);
    check('ctx A → sees exactly sandbox-A', r.rows.length === 1 && r.rows[0].id === SBX_A);
    let sbxInsBlocked = false;
    try {
      await t.query(
        `INSERT INTO sandbox.sandboxes (id, agent_id, workspace_id, status, configuration)
         VALUES ('b3333333-3333-3333-3333-333333333333',$1,$2,'running','{}'::jsonb)`,
        [AGENT_B, B]
      );
    } catch {
      sbxInsBlocked = true;
    }
    check('ctx A → cannot INSERT sandbox into workspace B (WITH CHECK denied)', sbxInsBlocked);
    r = await t.query(`UPDATE sandbox.sandboxes SET status='killed' WHERE id = $1`, [SBX_B]);
    check('ctx A → UPDATE of sandbox-B affects 0 rows', r.rowCount === 0);
    r = await t.query(`DELETE FROM sandbox.sandboxes WHERE id = $1`, [SBX_B]);
    check('ctx A → DELETE of sandbox-B affects 0 rows', r.rowCount === 0);

    // sandbox.sandbox_sessions — FORCEd RLS. Full 4-op set.
    r = await t.query(`SELECT id FROM sandbox.sandbox_sessions`);
    check('ctx A → sees exactly session-A', r.rows.length === 1 && r.rows[0].id === SESS_A);
    let sessInsBlocked = false;
    try {
      await t.query(
        `INSERT INTO sandbox.sandbox_sessions (id, sandbox_id, agent_id, workspace_id, status)
         VALUES ('c3333333-3333-3333-3333-333333333333',$1,$2,$3,'active')`,
        [SBX_B, AGENT_B, B]
      );
    } catch {
      sessInsBlocked = true;
    }
    check('ctx A → cannot INSERT session into workspace B (WITH CHECK denied)', sessInsBlocked);
    r = await t.query(`UPDATE sandbox.sandbox_sessions SET status='terminated' WHERE id = $1`, [SESS_B]);
    check('ctx A → UPDATE of session-B affects 0 rows', r.rowCount === 0);
    r = await t.query(`DELETE FROM sandbox.sandbox_sessions WHERE id = $1`, [SESS_B]);
    check('ctx A → DELETE of session-B affects 0 rows', r.rowCount === 0);

    // workspace.vault_secrets — FORCEd RLS (PR5; the AAD-bound ciphertext is the
    // defence-in-depth layer; this asserts the FIRST layer — the policy itself).
    r = await t.query(`SELECT key_name, ciphertext FROM workspace.vault_secrets`);
    check('ctx A → sees exactly vault row for A', r.rows.length === 1 && r.rows[0].ciphertext === 'ct-A');
    let vaultBlocked = false;
    try {
      await t.query(
        `INSERT INTO workspace.vault_secrets (workspace_id, key_name, ciphertext) VALUES ($1,'STRIPE_KEY','poisoned')`,
        [B]
      );
    } catch {
      vaultBlocked = true;
    }
    check('ctx A → cannot INSERT vault row into workspace B (WITH CHECK denied)', vaultBlocked);
    r = await t.query(`UPDATE workspace.vault_secrets SET ciphertext='swapped' WHERE workspace_id = $1`, [B]);
    check('ctx A → UPDATE of B vault affects 0 rows', r.rowCount === 0);
    r = await t.query(`DELETE FROM workspace.vault_secrets WHERE workspace_id = $1`, [B]);
    check('ctx A → DELETE of B vault affects 0 rows', r.rowCount === 0);

    // workspace.workspace_members — ENABLEd-not-FORCEd (the policy still applies
    // to rls_tester; it's only the owning role that bypasses, by design).
    r = await t.query(`SELECT workspace_id FROM workspace.workspace_members`);
    check('ctx A → sees only memberships of A', r.rows.length === 1 && r.rows[0].workspace_id === A);
    let memberBlocked = false;
    try {
      await t.query(
        `INSERT INTO workspace.workspace_members (workspace_id, principal_id, role) VALUES ($1,$2,'member')`,
        [B, principalId]
      );
    } catch {
      memberBlocked = true;
    }
    check('ctx A → cannot INSERT member into workspace B (WITH CHECK denied)', memberBlocked);
    r = await t.query(`UPDATE workspace.workspace_members SET role='member' WHERE workspace_id = $1`, [B]);
    check('ctx A → UPDATE of B members affects 0 rows', r.rowCount === 0);
    r = await t.query(`DELETE FROM workspace.workspace_members WHERE workspace_id = $1`, [B]);
    check('ctx A → DELETE of B members affects 0 rows', r.rowCount === 0);

    // Switching the GUC flips the visible row — one sanity is enough; the
    // per-table policies are exhaustively asserted above under ctx A.
    await t.query(`SELECT set_config('app.current_workspace',$1,false)`, [B]);
    r = await t.query(`SELECT id FROM agent.agents`);
    check('ctx B → sees exactly agent-B (GUC switch effective)', r.rows.length === 1 && r.rows[0].id === AGENT_B);

  } finally {
    await t.end();
  }

  // ── workspaces SELECT — branch 2 (`OR member of via current_principal`) ──────
  // This branch is what `principalContext` middleware uses for "list my
  // workspaces" with no specific workspace active. It requires the OWNER role,
  // not rls_tester: the EXISTS subquery reads workspace_members, which is
  // ENABLEd-not-FORCEd by design — only the owner role bypasses its policy so
  // the membership lookup actually returns rows. Under rls_tester the subquery
  // is itself RLS-blocked (the policy expects current_workspace, which is
  // empty under principalContext), so we use a separate owner connection
  // that faithfully models the app's actual call path.
  const wsBranchOwner = new pg.Client({ connectionString: OWNER_URL });
  await wsBranchOwner.connect();
  try {
    await wsBranchOwner.query(`SELECT set_config('app.current_workspace','',false)`);
    await wsBranchOwner.query(`SELECT set_config('app.current_principal',$1,false)`, [principalId]);
    const r = await wsBranchOwner.query(`SELECT id FROM workspace.workspaces`);
    const visible = new Set(r.rows.map((x) => x.id));
    check('principal ctx → sees workspace A via membership branch', visible.has(A));
    check('principal ctx → sees workspace B via membership branch', visible.has(B));
    await wsBranchOwner.query(`SELECT set_config('app.current_principal',$1,false)`, ['deadbeef-dead-beef-dead-beefdeadbeef']);
    const r2 = await wsBranchOwner.query(`SELECT count(*)::int n FROM workspace.workspaces`);
    check('principal ctx (non-member principal) → sees 0 workspaces', r2.rows[0].n === 0);
  } finally {
    await wsBranchOwner.end();
  }

  // ── teardown (superuser) ─────────────────────────────────────────────────────
  // Delete child rows first; workspace_members + vault_secrets cascade via the
  // workspace FK, but the sandbox/session rows do not (no FK to workspaces).
  await su.query(`DELETE FROM sandbox.sandbox_sessions WHERE id = ANY($1)`, [[SESS_A, SESS_B]]);
  await su.query(`DELETE FROM sandbox.sandboxes WHERE id = ANY($1)`, [[SBX_A, SBX_B]]);
  await su.query(`DELETE FROM agent.agents WHERE id = ANY($1)`, [[AGENT_A, AGENT_B]]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[A, B]]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ RLS isolation FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ RLS isolation holds: cross-workspace read + write denied at the DB (FORCEd)');
}

main().catch((e) => {
  console.error('rls-negative-test error:', e.message);
  process.exit(1);
});
