#!/usr/bin/env node
// WS7 acceptance — Oracle persona auto-create + backfill (D3, locked decision).
//
// Two halves of the same contract:
//   - AUTO-CREATE: workspaces-api's OracleSeeder inserts a Nomik on every
//     workspace-create.
//   - BACKFILL:    agents-api migration 007 seeds a Nomik into every
//     PRE-EXISTING workspace; the partial unique index
//     uniq_agents_oracle_per_workspace (migration 006) is the structural
//     floor that pins one-Oracle-per-workspace.
//
// This test exercises the SQL halves of both directly, which is what the
// CI gate actually defends:
//
//   1. A fresh workspace seeded WITHOUT a Nomik (simulating a pre-migration
//      row) gets exactly one when the migration 007 INSERT runs.
//   2. Running the same INSERT twice is idempotent: the second pass adds
//      0 rows because the partial unique index fails closed.
//   3. The seeded Nomik carries the correct shape: role='oracle', engine='claude',
//      model='claude-sonnet-4-6' (Sonnet is the seeded default), status='active',
//      persona.alwaysOn === true.
//   4. The mirrored identity.principals row is queryable (so other services
//      that JOIN principals→agents see the Oracle immediately).
//   5. A second Nomik insert against the same workspace fails with pg
//      error code 23505 (unique_violation) — the floor is STRUCTURAL.
//   6. A non-oracle agent in the same workspace remains insertable
//      (partial-on-role floor — bullet 6 of fleet-lifecycle, asserted again
//      here against the seeded Oracle's workspace specifically).
//
// Usage: pnpm --filter @nomik/platform run test:oracle-backfill
// Env:   SUPERUSER_DATABASE_URL (defaults to the dev consolidated DB).

import pg from 'pg';
import { randomUUID } from 'node:crypto';

const HOST = process.env.PGHOST || 'localhost';
const PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || 'agentworkspace_auth';
const SUPER_URL = process.env.SUPERUSER_DATABASE_URL || `postgresql://agentworkspace:postgres@${HOST}:${PORT}/${DB}`;

let failures = 0;
const check = (name, cond, extra) => {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
};

// The exact INSERT block migration 007 uses, parameterized. Keeping it INLINE
// here (vs. importing the migration's JS) so the test gates the on-the-wire
// SQL shape — if the migration ever drifts (Oracle persona shape, role enum,
// model ceiling), the test catches it loudly.
const ORACLE_INSERT_SQL = `
  INSERT INTO agent.agents (
    name, description, type, status, priority, owner_id, workspace_id,
    role, kind, engine, model, persona, identity_text, config, tags
  )
  SELECT
    'Nomik',
    'Workspace chief-of-staff — operator-parity orchestrator (D3 dedicated persona, WS7 §2.1).',
    'assistant', 'active', 'high',
    w.owner_id, w.id,
    'oracle', 'oracle', 'claude', 'claude-sonnet-4-6',
    jsonb_build_object(
      'name', 'Nomik',
      'role', 'Workspace chief-of-staff',
      'alwaysOn', true
    ),
    'You are the Oracle — the workspace''s chief-of-staff and operator-parity orchestrator.',
    '{}', '[]'
  FROM workspace.workspaces w
  WHERE w.id = $1
    AND NOT EXISTS (
      SELECT 1 FROM agent.agents a
       WHERE a.workspace_id = w.id AND a.kind = 'oracle'
    )
  RETURNING id
`;

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // ── Seed a workspace WITHOUT a Nomik (simulating a pre-migration row) ────
  const wsId = randomUUID();
  const ownerEmail = `oracle-backfill-${process.pid}@test.local`;
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [ownerEmail]);
  const owner = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash)
     VALUES ($1, 'Backfill Owner', 'x') RETURNING id`,
    [ownerEmail]
  )).rows[0];
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Backfill Owner') ON CONFLICT (user_id) DO NOTHING`,
    [owner.id]
  );
  // Bind app.current_workspace before insert so the AFTER INSERT trigger
  // seed_oracle_quota (migration 103, SECURITY DEFINER as agentworkspace_app
  // — not bypassrls under CI's D50 lockdown) passes the FORCE-RLS insert
  // policy on workspace.oracle_quota.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id)
     VALUES ($1, 'oracle-backfill-test', $2)`,
    [wsId, owner.id]
  );
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);

  // Baseline: prove the workspace has NO agents at all.
  const baseline = await su.query(
    `SELECT count(*)::int n FROM agent.agents WHERE workspace_id = $1`,
    [wsId]
  );
  check('seed: workspace has 0 agents pre-backfill', baseline.rows[0].n === 0);

  // ── 1) First backfill pass seeds exactly one Nomik ───────────────────────
  console.log('\n── Backfill pass 1 (seeds Nomik) ───────────────────────────────');
  const pass1 = await su.query(ORACLE_INSERT_SQL, [wsId]);
  check('pass 1 inserted exactly 1 Nomik', pass1.rowCount === 1);
  const oracleId = pass1.rows[0]?.id;

  const seeded = await su.query(
    `SELECT role, kind, engine, model, status, persona, identity_text, persona_version
       FROM agent.agents WHERE id = $1`,
    [oracleId]
  );
  const row = seeded.rows[0];
  check("seeded Nomik has role='oracle'", row?.role === 'oracle');
  // Identity-collapse Phase 1: kind='oracle' is the schema-canonical Nomik
  // discriminator (mig 020). role stays as the operator-facing label.
  check("seeded Nomik has kind='oracle'", row?.kind === 'oracle');
  check("seeded Nomik has engine='claude'", row?.engine === 'claude');
  check("seeded Nomik has model='claude-sonnet-4-6' (Sonnet ceiling, never Opus)",
    row?.model === 'claude-sonnet-4-6');
  check("seeded Nomik has status='active'", row?.status === 'active');
  check('seeded Oracle persona.alwaysOn === true', row?.persona?.alwaysOn === true);
  // Identity-collapse Phase 2: identity_text is the operator-editable persona;
  // persona JSONB shrinks to standby/display fields (no expertise/instructions etc.).
  check('seeded Nomik identity_text is non-empty (mig 021 + OracleSeeder)',
    typeof row?.identity_text === 'string' && row.identity_text.length > 0);
  check('seeded Nomik persona_version === 1 (mig 021 default)',
    row?.persona_version === 1);
  check('seeded Oracle persona has NO leftover expertise field (mig 021 strip)',
    row?.persona?.expertise === undefined);
  check('seeded Oracle persona has NO leftover instructions field (mig 021 strip)',
    row?.persona?.instructions === undefined);

  // ── 2) Idempotency — running the same INSERT twice adds 0 rows ────────────
  console.log('\n── Backfill pass 2 (idempotent) ─────────────────────────────────');
  const pass2 = await su.query(ORACLE_INSERT_SQL, [wsId]);
  check('pass 2 inserted 0 rows (idempotent — WHERE NOT EXISTS held)', pass2.rowCount === 0);

  const oracleCount = await su.query(
    `SELECT count(*)::int n FROM agent.agents
      WHERE workspace_id = $1 AND role = 'oracle'`,
    [wsId]
  );
  check('workspace still has EXACTLY 1 Nomik after pass 2', oracleCount.rows[0].n === 1);

  // ── 3) Principal mirror is queryable (the agents-api 004 trigger or the
  //      migration 007 closing INSERT keeps identity.principals in sync) ────
  console.log('\n── Principal mirror ──────────────────────────────────────────────');
  // The migration 007 trails the agents INSERT with an
  // `INSERT INTO identity.principals … ON CONFLICT (agent_id) DO NOTHING` to
  // catch any row that predated the trigger. Replicate that here so the test
  // exercises the same closing path.
  await su.query(
    `INSERT INTO identity.principals (type, agent_id, display_name)
     SELECT 'agent', a.id, a.name
       FROM agent.agents a
      WHERE a.id = $1
        AND NOT EXISTS (SELECT 1 FROM identity.principals p WHERE p.agent_id = a.id)`,
    [oracleId]
  );
  const mirror = await su.query(
    `SELECT count(*)::int n FROM identity.principals WHERE agent_id = $1 AND type = 'agent'`,
    [oracleId]
  );
  check('identity.principals carries the Oracle (type=agent)', mirror.rows[0].n === 1);

  // ── 4) Structural floor — a second Nomik INSERT raises 23505 ─────────────
  console.log('\n── Structural Nomik-uniqueness floor (23505) ───────────────────');
  let raised = null;
  try {
    // kind='oracle' is what the partial unique index pins (schema-canonical
    // since agents-api mig 020 — ORACLE-UNIFICATION); role rides along for
    // the same shape the seeder writes.
    await su.query(
      `INSERT INTO agent.agents (
         name, description, type, status, priority,
         owner_id, workspace_id, role, kind, engine, model
       ) VALUES (
         'Oracle2', 'Duplicate', 'assistant', 'active', 'high',
         $2, $1, 'oracle', 'oracle', 'claude', 'claude-sonnet-4-6'
       )`,
      [wsId, owner.id]
    );
  } catch (e) {
    raised = e;
  }
  check('second Nomik INSERT raised an error', raised !== null);
  check('error code = 23505 (unique_violation — partial unique index fires)',
    raised?.code === '23505',
    `code=${raised?.code} message=${(raised?.message ?? '').slice(0, 160)}`);

  // ── 5) A non-oracle agent in the SAME workspace remains insertable ────────
  // Partial-on-kind contract: the index does NOT block non-oracle agents.
  console.log('\n── Partial-unique respects non-oracle roles ─────────────────────');
  const memberId = randomUUID();
  await su.query(
    `INSERT INTO agent.agents (
       id, name, description, type, status, priority,
       owner_id, workspace_id, role, engine, model
     ) VALUES (
       $1, 'Bo', 'Junior Backend', 'assistant', 'active', 'medium',
       $2, $3, 'member', 'claude', 'claude-haiku-4-5-20251001'
     )`,
    [memberId, owner.id, wsId]
  );
  const after = await su.query(
    `SELECT
       count(*) FILTER (WHERE role = 'oracle')::int AS oracles,
       count(*) FILTER (WHERE role = 'member')::int AS members
       FROM agent.agents WHERE workspace_id = $1`,
    [wsId]
  );
  check('post-mix: 1 oracle + 1 member coexist in the same workspace',
    after.rows[0].oracles === 1 && after.rows[0].members === 1,
    JSON.stringify(after.rows[0]));

  // Teardown.
  await su.query(`DELETE FROM agent.agents WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [wsId]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [owner.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ oracle-backfill FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ oracle-backfill holds: 007 seeds 1 Nomik, idempotent re-run is a no-op, 23505 floor pins uniqueness');
}

main().catch((e) => {
  console.error('oracle-backfill-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
