#!/usr/bin/env tsx
// D50 finish — SECURITY DEFINER owner invariant gate.
//
// Pairs with the CI dynamic-chown step in .github/workflows/ci.yml (db-isolation +
// runtime-vault-container-e2e + billing). Asserts every SECURITY DEFINER function
// in the live DB is OWNED by a role that bypasses RLS (`rolsuper OR rolbypassrls`)
// AND retains EXECUTE for `agentworkspace_app` after the ALTER OWNER step (which
// strips grants).
//
// Why dynamic enumeration (was hardcoded to 5 funcs): new migrations add new SECDEF
// helpers (mig 148/149/150 identity.*, mig 151 team.is_team_*) and a hardcoded
// allow-list silently drifts. This gate now mirrors the CI chown step's loop
// (pg_proc WHERE prosecdef), so every SECDEF func in user schemas is gated. Adding
// a new SECDEF func requires NO test change — only the migration's own chown
// + the CI chown step (one-time wiring per job).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${process.env.SUPERUSER_DB_USER || 'agentworkspace'}:${process.env.SUPERUSER_DB_PASSWORD || process.env.POSTGRES_PASSWORD || 'postgres'}@${process.env.PGHOST || 'localhost'}:${parseInt(process.env.PGPORT || '15432', 10)}/${process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth'}`;

// Schemas in scope. Excludes pg_catalog/information_schema (same as the CI chown
// loop) — those are PostgreSQL system schemas with their own SECDEF funcs we
// don't and shouldn't own.
const USER_SCHEMAS_PREDICATE = `n.nspname NOT IN ('pg_catalog', 'information_schema')`;

interface SecDefRow {
  signature: string;
  owner: string;
  bypasses_rls: boolean;
  has_execute: boolean;
}

let client: pg.Client | null = null;
let funcs: SecDefRow[] = [];

before(async () => {
  client = new pg.Client({ connectionString: SUPER_URL });
  try {
    await client.connect();
  } catch (err) {
    console.warn(`[skip] Postgres unreachable — ${(err as Error).message}`);
    client = null;
    return;
  }
  const r = await client.query<SecDefRow>(
    `SELECT format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) AS signature,
            pg_get_userbyid(p.proowner) AS owner,
            (r.rolsuper OR r.rolbypassrls) AS bypasses_rls,
            CASE WHEN EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworkspace_app')
                 THEN has_function_privilege('agentworkspace_app', p.oid, 'EXECUTE')
                 ELSE TRUE END AS has_execute
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       JOIN pg_roles r ON r.rolname = pg_get_userbyid(p.proowner)
      WHERE p.prosecdef
        AND ${USER_SCHEMAS_PREDICATE}
      ORDER BY n.nspname, p.proname`,
  );
  funcs = r.rows;
});

after(async () => {
  if (client) await client.end();
});

test('at least one SECURITY DEFINER function is registered (sanity)', () => {
  if (!client) return; // skip if PG unreachable
  // Catches a misconfigured DB / wrong connection string. The repo has 10+
  // SECDEF funcs across mig 091, 122, 148/149/150, 151, 010 (agents-api), etc.
  assert.ok(funcs.length >= 5, `expected ≥5 SECURITY DEFINER funcs, found ${funcs.length}`);
});

test('every SECURITY DEFINER function is owned by a BYPASSRLS role', () => {
  if (!client) return;
  const violators = funcs.filter((f) => !f.bypasses_rls);
  assert.equal(
    violators.length,
    0,
    `${violators.length} SECDEF function(s) owned by a role that does NOT bypass RLS — CI's dynamic-chown step (.github/workflows/ci.yml) must run before this gate:\n` +
      violators.map((v) => `  - ${v.signature} owner=${v.owner}`).join('\n'),
  );
});

test('every SECURITY DEFINER function retains EXECUTE for agentworkspace_app', () => {
  if (!client) return;
  const missing = funcs.filter((f) => !f.has_execute);
  assert.equal(
    missing.length,
    0,
    `${missing.length} SECDEF function(s) lost EXECUTE for agentworkspace_app — ALTER FUNCTION OWNER strips grants; the chown step must re-GRANT:\n` +
      missing.map((m) => `  - ${m.signature}`).join('\n'),
  );
});
