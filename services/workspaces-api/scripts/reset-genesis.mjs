#!/usr/bin/env node
// Dev/QA tool — reset ONE workspace's Context-Genesis state so onboarding re-runs FROM FRESH.
//
// The producer (GenesisGraphPersistence) is idempotent: it skips if the workspace already has
// contexts. So to re-QA the onboarding sweep from scratch you must clear that workspace's
// genesis-persisted rows. This does exactly that — and ONLY that workspace's rows.
//
// Safety: dry-run by default (reports what WOULD be deleted); --yes to execute; runs in a single
// transaction; every statement is filtered by workspace_id. It uses SUPERUSER_DATABASE_URL (which
// bypasses RLS) precisely so the explicit workspace_id filter is the fence, not the GUC.
//
//   pnpm genesis:reset --ws <workspaceId>          # dry-run — report current state
//   pnpm genesis:reset --ws <workspaceId> --yes    # execute the reset
//
// What it clears (genesis-owned only): context_edge facts · record_contexts memberships · contexts ·
// person/organization entity records · context_sweep_run claims. It does NOT touch other object types
// (deals/contacts/etc.), the object_type schema registry, connector bindings, or anything else.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import pg from 'pg';

const args = process.argv.slice(2);
const valueOf = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const wsId = valueOf('--ws');
const execute = args.includes('--yes');

if (!wsId) { console.error('usage: pnpm genesis:reset --ws <workspaceId> [--yes]'); process.exit(1); }
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(wsId)) {
  console.error(`not a workspace UUID: ${wsId}`); process.exit(1);
}

const readEnv = (path, key) => {
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = line.match(new RegExp(`^\\s*${key}\\s*=\\s*(.+?)\\s*$`));
      if (m) return m[1].replace(/^["']|["']$/g, '');
    }
  } catch { /* no .env on disk */ }
  return undefined;
};

const envPath = join(dirname(fileURLToPath(import.meta.url)), '..', '.env');
const url = process.env.SUPERUSER_DATABASE_URL || readEnv(envPath, 'SUPERUSER_DATABASE_URL');
if (!url) { console.error('SUPERUSER_DATABASE_URL not set (checked process.env and services/workspaces-api/.env)'); process.exit(1); }

// children → parents, so an explicit order needs no reliance on cascade timing.
const TARGETS = [
  ['context_edge facts',          'workspace.context_edge',      'workspace_id = $1'],
  ['record_contexts memberships', 'workspace.record_contexts',   'workspace_id = $1'],
  ['contexts',                    'workspace.context',           'workspace_id = $1'],
  ['person/organization records', 'workspace.record',            `workspace_id = $1 AND object_type IN ('person','organization')`],
  ['context_sweep_run claims',    'workspace.context_sweep_run', 'workspace_id = $1'],
];

const client = new pg.Client({ connectionString: url });
await client.connect();
try {
  await client.query('BEGIN');

  const ws = await client.query('SELECT id FROM workspace.workspaces WHERE id = $1', [wsId]);
  if (!ws.rows[0]) { console.error(`workspace ${wsId} not found`); await client.query('ROLLBACK'); process.exit(1); }

  console.log(`\nContext-Genesis state for workspace ${wsId}:`);
  let total = 0;
  for (const [label, table, where] of TARGETS) {
    const n = Number((await client.query(`SELECT count(*) FROM ${table} WHERE ${where}`, [wsId])).rows[0].count);
    total += n;
    console.log(`  ${String(n).padStart(6)}  ${label}`);
  }

  if (total === 0) {
    console.log('\nAlready fresh — nothing persisted. The next sweep will build from scratch.');
    await client.query('ROLLBACK');
    process.exit(0);
  }
  if (!execute) {
    console.log('\nDRY RUN — nothing deleted. Re-run with --yes to clear and QA from fresh.');
    await client.query('ROLLBACK');
    process.exit(0);
  }

  const cleared = [];
  for (const [label, table, where] of TARGETS) {
    const r = await client.query(`DELETE FROM ${table} WHERE ${where}`, [wsId]);
    cleared.push(`${r.rowCount} ${label}`);
  }
  await client.query('COMMIT');
  console.log(`\n✓ cleared — ${cleared.join(' · ')}.`);
  console.log('  Re-run the sweep at /genesis: the producer will rebuild the graph from fresh.');
} catch (e) {
  await client.query('ROLLBACK').catch(() => {});
  console.error('\nreset failed (rolled back):', e.message);
  process.exit(1);
} finally {
  await client.end();
}
