#!/usr/bin/env node
// WS7 acceptance — fleet identity + lifecycle round-trip.
//
// SQL-shaped because the lifecycle's HTTP shape is being re-rewired by WS11
// §2.3 (service-token + RequestedBy on the runtime-api S2S call); booting
// agents-api+runtime-api together in CI would be flaky against that churn.
// Here we lock the load-bearing INVARIANTS the dispatch ships:
//
//   1. Migration 006 columns exist on agent.agents (role/squad_id/engine/
//      model/persona JSONB) and the expanded status CHECK admits 'resting'
//      + 'retired'.
//   2. uniq_agents_oracle_per_workspace is the structural Nomik-uniqueness
//      floor (partial unique index on workspace_id WHERE kind='oracle' —
//      kind is schema-canonical since agents-api mig 020).
//   3. A round-trip insert preserves role/squad_id/engine/model + persona
//      jsonb (so the agents-api repo's write/read maps stay honest).
//   4. The status enum admits 'resting' + 'retired' (the new transitions
//      WS7 added: Agent.rest() / Agent.retire() / Agent.wake()).
//   5. agent.create capability primitive is registered with gateClass=
//      'approval' (Org-change class) so a hire over caps is parked as an
//      approval rather than auto-running.
//   6. Two non-oracle agents in the SAME workspace are allowed (the unique
//      index is partial — it ONLY pins kind='oracle').
//
// Usage: pnpm --filter @nomik/platform run test:fleet-lifecycle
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

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // ── 1) Migration 006 column shape on agent.agents ──────────────────────────
  console.log('── Migration 006 columns ─────────────────────────────────────────');
  const cols = await su.query(
    `SELECT column_name, data_type
       FROM information_schema.columns
      WHERE table_schema = 'agent' AND table_name = 'agents'`
  );
  const byName = Object.fromEntries(cols.rows.map((r) => [r.column_name, r.data_type]));
  for (const c of ['role', 'squad_id', 'engine', 'model', 'persona']) {
    check(`agent.agents.${c} exists`, c in byName, JSON.stringify(byName).slice(0, 200));
  }
  check(`agent.agents.persona is jsonb`, byName.persona === 'jsonb');
  check(`agent.agents.squad_id is uuid`, byName.squad_id === 'uuid');

  // ── 2) Nomik uniqueness floor (partial unique index) ──────────────────────
  console.log('\n── Nomik uniqueness floor ──────────────────────────────────────');
  const idx = await su.query(
    `SELECT indexdef
       FROM pg_indexes
      WHERE schemaname = 'agent' AND tablename = 'agents'
        AND indexname = 'uniq_agents_oracle_per_workspace'`
  );
  check('uniq_agents_oracle_per_workspace exists', idx.rowCount === 1);
  // The partial-WHERE is the part that makes this a Oracle-only constraint;
  // a non-partial unique on workspace_id would also block non-oracle agents.
  check(
    "uniq_agents_oracle_per_workspace is partial WHERE kind='oracle'",
    idx.rowCount === 1
      // PG renders the partial predicate with a text cast + extra parens, e.g.
      // `WHERE ((kind)::text = 'oracle'::text)` — accept that form alongside
      // the bare `WHERE kind = 'oracle'`. kind (not role) is schema-canonical
      // since agents-api mig 020 (ORACLE-UNIFICATION).
      && /WHERE\s+\(?.*\bkind\b(?:\)?::text)?\s*=\s*'oracle'(?:::text)?\)?/i.test(idx.rows[0].indexdef),
    idx.rows[0]?.indexdef
  );

  // ── 3) Status CHECK admits 'resting' + 'retired' ───────────────────────────
  console.log('\n── Status CHECK (resting/retired) ───────────────────────────────');
  const chk = await su.query(
    `SELECT pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'agent' AND r.relname = 'agents'
        AND c.conname = 'valid_status'`
  );
  const checkDef = chk.rows[0]?.def ?? '';
  check("valid_status admits 'resting'", /'resting'/.test(checkDef), checkDef);
  check("valid_status admits 'retired'", /'retired'/.test(checkDef), checkDef);

  // ── 4) Round-trip an agent with the WS7 fields populated ───────────────────
  console.log('\n── Round-trip insert (role/squad/engine/model/persona) ──────────');
  // Seed a workspace + owner principal so the FK to identity.principals(agent_id)
  // trigger from agents-api migration 004 doesn't fight us, and so RLS-aware
  // queries downstream can resolve the workspace id.
  const wsId = randomUUID();
  const ownerEmail = `fleet-lifecycle-${process.pid}@test.local`;
  await su.query(`DELETE FROM auth.users WHERE email = $1`, [ownerEmail]);
  const ownerRow = (await su.query(
    `INSERT INTO auth.users (email, display_name, password_hash)
     VALUES ($1, 'Fleet Lifecycle Owner', 'x') RETURNING id`,
    [ownerEmail]
  )).rows[0];
  await su.query(
    `INSERT INTO identity.principals (type, user_id, display_name)
     VALUES ('human', $1, 'Fleet Lifecycle Owner')
     ON CONFLICT (user_id) DO NOTHING`,
    [ownerRow.id]
  );
  // Bind app.current_workspace BEFORE the workspace insert too, so the
  // AFTER INSERT trigger seed_oracle_quota (migration 103, SECURITY DEFINER
  // as agentworkspace_app which is NOT bypassrls under CI's D50 lockdown)
  // passes the FORCE-RLS insert policy on workspace.oracle_quota.
  await su.query(`SELECT set_config('app.current_workspace', $1, false)`, [wsId]);
  await su.query(
    `INSERT INTO workspace.workspaces (id, name, owner_id)
     VALUES ($1, 'fleet-lifecycle-test', $2)`,
    [wsId, ownerRow.id]
  );

  // Seed a squad in workspace_squads (migration 014) so the squad_id FK + RLS
  // policy admit the row when we link an agent to it. PG's `SET` doesn't
  // accept bound params — use `set_config()` instead.
  const squadId = (await su.query(
    `INSERT INTO workspace.workspace_squads (workspace_id, name, description)
     VALUES ($1, 'platform', 'Platform squad — owns infra + reliability')
     RETURNING id`,
    [wsId]
  )).rows[0].id;
  await su.query(`SELECT set_config('app.current_workspace', '', false)`);

  // Round-trip: insert an agent with role + squad_id + engine + model + persona,
  // read it back, prove the columns survived.
  const agentId = randomUUID();
  const personaJson = JSON.stringify({
    name: 'Devin',
    role: 'Senior Backend Engineer',
    expertise: ['TypeScript/Node', 'APIs & services'],
    instructions: 'You are Devin. Build clean services.'
  });
  await su.query(
    `INSERT INTO agent.agents (
       id, name, description, type, status, priority,
       owner_id, workspace_id, role, squad_id, engine, model, persona
     ) VALUES (
       $1, 'Devin', 'Senior Backend Engineer', 'assistant', 'active', 'medium',
       $2, $3, 'member', $4, 'codex', 'gpt-5-codex', $5::jsonb
     )`,
    [agentId, ownerRow.id, wsId, squadId, personaJson]
  );
  const back = await su.query(
    `SELECT role, squad_id, engine, model, persona
       FROM agent.agents WHERE id = $1`,
    [agentId]
  );
  const row = back.rows[0];
  check('round-trip: role survived', row?.role === 'member');
  check('round-trip: squad_id survived', row?.squad_id === squadId);
  check('round-trip: engine survived', row?.engine === 'codex');
  check('round-trip: model survived', row?.model === 'gpt-5-codex');
  check('round-trip: persona.name survived', row?.persona?.name === 'Devin');
  check('round-trip: persona.expertise survived',
    Array.isArray(row?.persona?.expertise) && row.persona.expertise.includes('TypeScript/Node'));

  // ── 5) capability primitive `agent.create` is gateClass='approval' ─────────
  console.log('\n── Capability registry: agent.create is approval-gated ──────────');
  const { PRIMITIVES } = await import('../dist/capabilities/index.js');
  check("PRIMITIVES['agent.create'] present", 'agent.create' in PRIMITIVES);
  check("PRIMITIVES['agent.create'].gateClass === 'approval'",
    PRIMITIVES['agent.create']?.gateClass === 'approval',
    JSON.stringify(PRIMITIVES['agent.create']));
  check("PRIMITIVES['agent.retire'].gateClass === 'approval'",
    PRIMITIVES['agent.retire']?.gateClass === 'approval');
  // Self-grow: every hire/retire is an admin-gated registry entry.
  check("PRIMITIVES['agent.create'].minRole === 'admin'",
    PRIMITIVES['agent.create']?.minRole === 'admin');

  // ── 6) Two non-oracle agents in the SAME workspace ARE allowed ─────────────
  // The unique index is partial-on-role='oracle'; non-oracle agents must not
  // be constrained to one per workspace.
  console.log('\n── Partial-unique floor: only oracle is per-workspace-unique ────');
  const agent2Id = randomUUID();
  await su.query(
    `INSERT INTO agent.agents (
       id, name, description, type, status, priority,
       owner_id, workspace_id, role, engine, model
     ) VALUES (
       $1, 'Bo', 'Junior Backend', 'assistant', 'active', 'medium',
       $2, $3, 'member', 'claude', 'claude-haiku-4-5-20251001'
     )`,
    [agent2Id, ownerRow.id, wsId]
  );
  const sameWs = await su.query(
    `SELECT count(*)::int n FROM agent.agents
      WHERE workspace_id = $1 AND role = 'member'`,
    [wsId]
  );
  check('two member-role agents in the same workspace coexist', sameWs.rows[0].n === 2);

  // Teardown.
  await su.query(`DELETE FROM agent.agents WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.workspace_squads WHERE workspace_id = $1`, [wsId]);
  await su.query(`DELETE FROM workspace.workspaces WHERE id = $1`, [wsId]);
  await su.query(`DELETE FROM auth.users WHERE id = $1`, [ownerRow.id]);
  await su.end();

  if (failures > 0) {
    console.error(`\n❌ fleet-lifecycle FAILED: ${failures} assertion(s) did not hold`);
    process.exit(1);
  }
  console.log('\n✅ fleet-lifecycle holds: WS7 fields round-trip, oracle uniqueness is partial, agent.create is approval-gated');
}

main().catch((e) => {
  console.error('fleet-lifecycle-test error:', e instanceof Error ? e.message : String(e));
  process.exit(1);
});
