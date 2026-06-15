#!/usr/bin/env node
// WS-ISO acceptance — agentId uniqueness is load-bearing for the NATS subject
// namespacing inside a per-tenant account (PR4 P3). The defense layered above
// the account boundary is: agentId is a v4 UUID, fleet-wide unique, enforced
// at the database. If either the agents PK or the principals(agent_id) UNIQUE
// silently regresses, the in-process maps in
// services/runtime-api/src/infrastructure/messaging/NatsAgentMessagingGateway.ts:273
// (heartbeatAt, roleOf, personaOf — all keyed by agentId without a wsId composite)
// would mis-attribute state across workspaces inside the same gateway process.
//
// This test asserts the constraints exist; nats-isolation-test.mjs Leg 3 asserts
// the runtime boundary holds even if the schema ever did break.
//
// Usage: pnpm --filter @nomik/platform run test:agent-id-uniqueness
// Env: SUPERUSER_DATABASE_URL (defaults to the dev consolidated DB).

import pg from 'pg';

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

  // ── 1) agent.agents.id is a PRIMARY KEY on a single UUID column ────────────
  // The PK is what guarantees fleet-wide uniqueness — there is no
  // (workspace_id, id) composite anywhere, only the global PK.
  const pk = await su.query(
    `SELECT a.attname, t.typname
     FROM   pg_constraint c
     JOIN   pg_class      r ON r.oid = c.conrelid
     JOIN   pg_namespace  n ON n.oid = r.relnamespace
     JOIN   unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
     JOIN   pg_attribute  a ON a.attrelid = r.oid AND a.attnum = k.attnum
     JOIN   pg_type       t ON t.oid = a.atttypid
     WHERE  n.nspname = 'agent' AND r.relname = 'agents' AND c.contype = 'p'
     ORDER  BY k.ord`
  );
  check('agent.agents has a PRIMARY KEY', pk.rows.length >= 1);
  check('agent.agents PK is exactly one column', pk.rows.length === 1, pk.rows.length);
  check('agent.agents PK column is `id`', pk.rows[0]?.attname === 'id', pk.rows[0]?.attname);
  check('agent.agents PK column is UUID', pk.rows[0]?.typname === 'uuid', pk.rows[0]?.typname);

  // ── 2) identity.principals.agent_id has a UNIQUE index ─────────────────────
  // Partial (`WHERE agent_id IS NOT NULL`) is correct: human principals leave
  // agent_id null. The unique-on-not-null clause is what enforces "one
  // principal per agent" while allowing many humans.
  const ix = await su.query(
    `SELECT i.indexname, i.indexdef
     FROM   pg_indexes i
     WHERE  i.schemaname = 'identity' AND i.tablename = 'principals'
       AND  i.indexdef ILIKE '%UNIQUE%'
       AND  i.indexdef ILIKE '%agent_id%'`
  );
  check('identity.principals has a UNIQUE index on agent_id', ix.rows.length >= 1, ix.rows);
  const def = ix.rows[0]?.indexdef ?? '';
  check(
    'principals.agent_id unique index is partial WHERE agent_id IS NOT NULL',
    /WHERE\s*\(?\s*agent_id\s+IS\s+NOT\s+NULL\s*\)?/i.test(def),
    def,
  );

  // ── 3) The constraints actually reject a collision (live insert probe) ─────
  // Strongest signal — we don't trust the catalog alone; we make the DB refuse
  // a duplicate. Wraps in a transaction we always roll back so the test is
  // idempotent; each expected-to-fail insert sits inside its own SAVEPOINT
  // so the unique-violation doesn't poison the outer transaction.
  await su.query('BEGIN');
  try {
    const collide = '00000000-0000-0000-0000-c0111d3a9000';
    await su.query(
      `INSERT INTO agent.agents (id, name, owner_id) VALUES ($1, 'collide-a', '11111111-1111-1111-1111-111111111111')`,
      [collide],
    );

    await su.query('SAVEPOINT pk_probe');
    let pkRejected = false;
    try {
      await su.query(
        `INSERT INTO agent.agents (id, name, owner_id) VALUES ($1, 'collide-b', '22222222-2222-2222-2222-222222222222')`,
        [collide],
      );
    } catch (e) {
      pkRejected = /duplicate key|unique/i.test(e.message);
    } finally {
      await su.query('ROLLBACK TO SAVEPOINT pk_probe');
    }
    check('PK rejects a second agent.agents row with the same id', pkRejected);

    // Now prove the principals unique index also fires.
    await su.query(
      `INSERT INTO identity.principals (id, type, agent_id) VALUES (gen_random_uuid(), 'agent', $1)`,
      [collide],
    );
    await su.query('SAVEPOINT principal_probe');
    let principalRejected = false;
    try {
      await su.query(
        `INSERT INTO identity.principals (id, type, agent_id) VALUES (gen_random_uuid(), 'agent', $1)`,
        [collide],
      );
    } catch (e) {
      principalRejected = /duplicate key|unique/i.test(e.message);
    } finally {
      await su.query('ROLLBACK TO SAVEPOINT principal_probe');
    }
    check('principals(agent_id) UNIQUE rejects a second mapping to the same agent', principalRejected);
  } finally {
    await su.query('ROLLBACK');
  }

  await su.end();

  if (failures > 0) {
    console.error(`\n❌ agentId uniqueness: ${failures} check(s) failed`);
    process.exit(1);
  }
  console.log('\n✅ agentId uniqueness holds (PK + principals UNIQUE + live rejection)');
}

main().catch((e) => {
  console.error('agent-id-uniqueness-test error:', e);
  process.exit(1);
});
