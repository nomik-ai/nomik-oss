#!/usr/bin/env node
// D50 — verify the application Postgres role is least-privilege.
//
// FORCE RLS only enforces isolation when the connecting role lacks BYPASSRLS.
// SUPERUSER implicitly carries BYPASSRLS (and every other attribute). If the
// app role connects as SUPERUSER, every WS-ISO acceptance bullet for the
// SQL-layer isolation contract is silently inert.
//
// This test connects via OWNER_DATABASE_URL (the same role services use in
// CI / dev) and asserts pg_roles shows the role with:
//   rolsuper      = false
//   rolbypassrls  = false
//   rolcreaterole = false
//   rolcreatedb   = false
//
// Reports:  docs/qa-reports/api/agents-api.md NEW-1,
//           docs/qa-reports/frontend/cross-app-integration.md R2-NEW-1.
// Spec:     docs/specs/WS-ISO-identity-tenancy-isolation.md §3 (FORCE RLS).
// Decision: D50 (docs/product/PRODUCT-OPEN-QUESTIONS.md).

import pg from 'pg';

const OWNER_URL = process.env.OWNER_DATABASE_URL;
if (!OWNER_URL) {
  console.error('❌ OWNER_DATABASE_URL not set');
  process.exit(2);
}

// The role name is the connection user — extract from the URL so this test
// works in both CI (agentworkspace_app) and local dev (agentworkspace).
const url = new URL(OWNER_URL);
const ROLE_NAME = decodeURIComponent(url.username);
if (!ROLE_NAME) {
  console.error('❌ OWNER_DATABASE_URL has no user component');
  process.exit(2);
}

const client = new pg.Client({ connectionString: OWNER_URL });

let exitCode = 0;
try {
  await client.connect();

  // Confirm we're actually connected as the role we expect to test (defense
  // against a misconfigured URL silently passing the test against postgres).
  const sessionUser = (await client.query('SELECT current_user')).rows[0].current_user;
  if (sessionUser !== ROLE_NAME) {
    console.error(`❌ session user mismatch: expected ${ROLE_NAME}, got ${sessionUser}`);
    process.exit(2);
  }

  const r = await client.query(
    `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
     FROM pg_roles WHERE rolname = $1`,
    [ROLE_NAME]
  );
  if (r.rows.length === 0) {
    console.error(`❌ role ${ROLE_NAME} not found in pg_roles`);
    process.exit(2);
  }
  const row = r.rows[0];

  const violations = [];
  if (row.rolsuper)      violations.push('rolsuper=t (SUPERUSER bypasses RLS)');
  if (row.rolbypassrls)  violations.push('rolbypassrls=t (defeats FORCE RLS)');
  if (row.rolcreaterole) violations.push('rolcreaterole=t (can escalate)');
  if (row.rolcreatedb)   violations.push('rolcreatedb=t (over-privileged)');
  if (row.rolreplication) violations.push('rolreplication=t (over-privileged)');

  if (violations.length === 0) {
    console.log(`✅ role ${ROLE_NAME} is least-privilege (D50 satisfied)`);
    console.log(`   rolsuper=f rolbypassrls=f rolcreaterole=f rolcreatedb=f rolreplication=f`);
  } else {
    console.error(`❌ D50 violation on role ${ROLE_NAME}:`);
    for (const v of violations) console.error(`   - ${v}`);
    console.error(`\nRemediation:`);
    console.error(`  - Fresh dev env:    ./scripts/dev/bootstrap-dev.sh --reset-pg`);
    console.error(`  - Existing dev env: ./scripts/db/demote-app-role.sh`);
    console.error(`  - CI:               role should be created with NOSUPERUSER NOBYPASSRLS`);
    exitCode = 1;
  }
} catch (err) {
  console.error('❌ role-least-privilege test failed:', err.message);
  exitCode = 2;
} finally {
  await client.end().catch(() => {});
}

process.exit(exitCode);
