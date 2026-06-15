#!/usr/bin/env node
// GRANT hygiene gate — lint-style check that every tenant table in the
// `workspace`, `agent`, `sandbox`, and `team` schemas has the expected
// GRANTs to the rls_tester role. Closes the "GRANT apply gap" class:
//
//   When a new tenant table is added (workspace.notification was the
//   trigger: migration 054 enabled FORCE RLS + policies but DID NOT grant
//   the table to rls_tester), the cross-tenant RLS isolation tests
//   silently skip that table because rls_tester can't connect. The
//   negative-path coverage goes from "RLS enforced across every table" to
//   "RLS enforced across every table the test role can reach" — a quiet,
//   table-by-table regression.
//
// This test enumerates tenant tables and asserts rls_tester has the
// expected privileges (SELECT, INSERT, UPDATE, DELETE). Fails if any
// new table is missing them, surfacing the gap at migration-author time
// instead of months later when QA notices RLS leaks.
//
// Allowlist: a few utility/operational tables don't need rls_tester
// access (e.g. migration log tables, schema-only marker tables). Add to
// EXCLUDE_TABLES below with a one-line rationale.
//
// Usage: pnpm --filter @nomik/platform run test:grants-hygiene
// Env:   SUPERUSER_DATABASE_URL (read pg_catalog + information_schema)

import pg from 'pg';

const SUPER_URL = process.env.SUPERUSER_DATABASE_URL
  || `postgresql://agentworkspace:postgres@${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || '15432'}/${process.env.CONSOLIDATED_DB || 'agentworkspace_auth'}`;

// Schemas we expect to hold tenant data (i.e. the rls_tester role must
// reach every table for negative-path RLS tests to be honest).
const TENANT_SCHEMAS = ['workspace', 'agent', 'sandbox', 'team'];

// Privileges every tenant table must grant rls_tester. The role's RLS
// policy bypass is configured at role-level (NOT BYPASSRLS) so these
// grants alone don't relax isolation — they only allow the role to
// ATTEMPT operations whose RLS policy gets to decide allow/deny.
const REQUIRED_PRIVS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];

// Tables that legitimately don't need rls_tester access. Add with a
// one-line rationale so the next reader can re-check whether the
// exclusion is still valid.
const EXCLUDE_TABLES = new Set([
  // Migration metadata tables — the MigrationRunner's own bookkeeping.
  // They have no workspace_id column and are not under RLS at all; the
  // test role has no reason to touch them.
  'agent.migrations',
  'sandbox.migrations',
  // Inbound-routing indexes for WhatsApp + voice. INTENTIONALLY NOT RLS:
  // both are read on the inbound webhook path where NO workspace context
  // is yet bound (the lookup IS what discovers the workspace). Data is
  // non-secret routing metadata; HMAC on the receiver still gates events.
  // Authorial rationale lives in migrations 127 + 137.
  'workspace.whatsapp_inbound_routing',
  'workspace.voice_inbound_routing',
]);

let failures = 0;
function check(name, cond, extra) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    console.error(`  ❌ ${name}`, extra ?? '');
    failures++;
  }
}

async function main() {
  const su = new pg.Client({ connectionString: SUPER_URL });
  await su.connect();

  // Confirm rls_tester exists — without it the entire gate is meaningless
  // (CI provisions it; locally it's created by bootstrap-dev.sh).
  const role = await su.query(`SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester'`);
  if (role.rows.length === 0) {
    console.error('❌ rls_tester role not found — GRANT hygiene test cannot run');
    console.error('   CI provisions this role; locally run ./scripts/dev/bootstrap-dev.sh');
    process.exit(2);
  }

  // Enumerate every base table in the tenant schemas.
  const tables = await su.query(
    `SELECT table_schema, table_name
       FROM information_schema.tables
      WHERE table_schema = ANY($1)
        AND table_type = 'BASE TABLE'
      ORDER BY table_schema, table_name`,
    [TENANT_SCHEMAS],
  );

  console.log(`\nGRANT hygiene — auditing ${tables.rows.length} tenant tables across ${TENANT_SCHEMAS.length} schemas`);

  let auditedCount = 0;
  let missingGrants = 0;
  for (const t of tables.rows) {
    const fqn = `${t.table_schema}.${t.table_name}`;
    if (EXCLUDE_TABLES.has(fqn)) continue;
    auditedCount += 1;

    // Pull every privilege rls_tester holds on this table.
    const privs = await su.query(
      `SELECT privilege_type
         FROM information_schema.role_table_grants
        WHERE grantee = 'rls_tester'
          AND table_schema = $1
          AND table_name = $2`,
      [t.table_schema, t.table_name],
    );
    const held = new Set(privs.rows.map((r) => r.privilege_type));
    const missing = REQUIRED_PRIVS.filter((p) => !held.has(p));

    if (missing.length === 0) {
      // Quiet pass — print only if VERBOSE for debugging.
      if (process.env.VERBOSE) console.log(`  ✅ ${fqn}: ${Array.from(held).sort().join(',')}`);
    } else {
      console.error(`  ❌ ${fqn}: missing ${missing.join(',')} (has ${Array.from(held).sort().join(',') || '∅'})`);
      missingGrants += 1;
      failures += 1;
    }
  }

  console.log(`\nAudited ${auditedCount} tables; ${auditedCount - missingGrants} pass, ${missingGrants} missing grants.`);
  check(`every tenant table has rls_tester ${REQUIRED_PRIVS.join('/')}`, missingGrants === 0);

  await su.end();

  if (failures > 0) {
    console.error(`\n❌ GRANT hygiene FAILED — fix by adding to the migration that creates the table:`);
    console.error(`   DO $$ BEGIN`);
    console.error(`     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester') THEN`);
    console.error(`       EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON <schema>.<table> TO rls_tester';`);
    console.error(`     END IF;`);
    console.error(`   END $$;`);
    process.exit(1);
  }
  console.log('\n✅ GRANT hygiene holds: every tenant table is reachable by rls_tester for honest RLS testing');
}

main().catch((e) => {
  console.error('grants-hygiene-test error:', e?.stack || e?.message || e);
  process.exit(1);
});
