// MONEY-SAFETY regression: a mandate cap must hold under CONCURRENT consumes.
//
// The invariant the whole mandate system rests on — "overspend structurally
// impossible" — was once violated: tryConsume's cap gate (the disp SELECT) and
// the consume (the upd UPDATE) were not atomic, so N concurrent dispatches each
// read a stale `consumed`, all passed the gate, and all applied their increment.
// PROVEN before the fix: 8×60 against a cap of 100 → consumed 480. The fix takes
// a FOR UPDATE row lock on the grant up front (`locked AS MATERIALIZED ... FOR
// UPDATE`) so same-mandate consumes serialize and each gates against the
// committed value.
//
// This test fires 8 GENUINELY parallel consumes (raw pg.Client connections — the
// app pool / runInWorkspace would serialize them and hide the race) and asserts
// the cap is never breached. Self-contained: creates its own workspace + grant,
// cleans up. Skips when no DB is reachable (mirrors the other DB-backed tests).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || process.env.POSTGRES_PORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL || `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

// The EXACT tryConsume consume statement — kept in lock-step with
// ActionGrantRepository.tryConsume. If that CTE changes, change it here too;
// the assertion below is what guarantees the change stays overspend-safe.
const CONSUME = `WITH locked AS MATERIALIZED (
  SELECT g.id, g.workspace_id, g.amount_cap, g.window_cap, g.consumed, g.currency, g.payee_match
    FROM workspace.action_grant g
   WHERE g.id=$1 AND g.workspace_id=$2 AND g.source='signed' AND g.revoked_at IS NULL
     AND (g.expires_at IS NULL OR g.expires_at>now())
   FOR UPDATE
), disp AS (
  INSERT INTO workspace.grant_dispatch (workspace_id, grant_id, dispatch_id)
  SELECT l.workspace_id, l.id, $4 FROM locked l
   WHERE (l.amount_cap IS NOT NULL OR l.window_cap IS NOT NULL)
     AND ($3<=l.amount_cap OR l.amount_cap IS NULL)
     AND (l.window_cap IS NULL OR l.consumed+$3<=l.window_cap)
     AND (l.currency IS NULL OR l.currency=$5)
     AND (l.payee_match IS NULL OR l.payee_match->>'mode'='any'
          OR ($6::text IS NOT NULL AND l.payee_match->>'mode'='allowlist'
              AND $6::text = ANY (SELECT jsonb_array_elements_text(l.payee_match->'payees'))))
  ON CONFLICT (workspace_id, dispatch_id) DO NOTHING RETURNING grant_id
), upd AS (
  UPDATE workspace.action_grant ag SET consumed=ag.consumed+$3 FROM disp WHERE ag.id=disp.grant_id
  RETURNING ag.consumed, ag.workspace_id, ag.connector_kind, ag.action_name, ag.currency, ag.window_started
), debit AS (
  INSERT INTO workspace.grant_debit (workspace_id,grant_id,amount,currency,payee,connector_kind,action_name,approval_id,dispatch_id,window_anchor)
  SELECT workspace_id,$1,$3,COALESCE($5,currency),$7,connector_kind,action_name,$8,$4,COALESCE(window_started,now()) FROM upd RETURNING id AS debit_id
) SELECT debit.debit_id, (SELECT consumed FROM upd) AS consumed FROM debit`;

// Static guard: the inline concurrency test above proves the LOCKING PATTERN is
// overspend-safe, but it runs its own copy of the CTE. This asserts the ACTUAL
// repo method still USES that pattern — so removing the row lock from
// ActionGrantRepository.tryConsume fails the suite even though the inline test
// can't see the repo regression (the pool would serialize a repo-driven race).
test('ActionGrantRepository.tryConsume holds the grant row lock (FOR UPDATE)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, '../../src/modules/approvals/ActionGrantRepository.ts'), 'utf8');
  const consume = src.slice(src.indexOf('async tryConsume'), src.indexOf('async reverseConsume'));
  assert.ok(consume.length > 0, 'could not locate tryConsume in the repo source');
  assert.match(consume, /FOR UPDATE/, 'tryConsume must take a FOR UPDATE row lock on the grant (else concurrent dispatches overspend)');
  assert.match(consume, /locked AS MATERIALIZED/, 'the lock must be MATERIALIZED so it runs once, up front, before the cap gate');
  // the cap gate must read the LOCKED row (l.consumed), not an unlocked grant (g.consumed)
  assert.match(consume, /l\.consumed\s*\+\s*\$3\s*<=\s*l\.window_cap/, 'the window-cap gate must check the LOCKED row (l.consumed), not an unlocked read');
});

test('ActionGrantRepository.reverseConsume gates the restore on the dispatch DELETE (idempotent)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(join(here, '../../src/modules/approvals/ActionGrantRepository.ts'), 'utf8');
  const reverse = src.slice(src.indexOf('async reverseConsume'), src.indexOf('async rolloverDueWindows'));
  assert.ok(reverse.length > 0, 'could not locate reverseConsume in the repo source');
  // the consumed-decrement must be gated on `del` (the dispatch-lock DELETE) so a
  // SECOND reverse of the same dispatch is a no-op. Without `FROM del ... = del.grant_id`
  // a double-reverse decremented consumed twice (freeing other dispatches' budget)
  // and wrote a second negative debit (ledger corruption).
  assert.match(reverse, /FROM del/, 'reverseConsume restore must join `del` so the decrement only applies when the dispatch lock was actually deleted');
  assert.match(reverse, /ag\.id\s*=\s*del\.grant_id/, 'the restore UPDATE must be gated on del.grant_id (idempotent reverse)');
});

async function reachable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: SUPER_URL });
  try { await c.connect(); await c.end(); return true; } catch { return false; }
}

test('mandate cap holds under 8 concurrent consumes (no overspend)', async (t) => {
  if (!(await reachable())) { t.skip('no database reachable'); return; }

  const admin = new pg.Client({ connectionString: SUPER_URL });
  await admin.connect();
  // borrow any existing workspace (FK target); skip if the schema isn't seeded
  const ws = (await admin.query(`SELECT id FROM workspace.workspaces LIMIT 1`)).rows[0]?.id as string | undefined;
  if (!ws) { await admin.end(); t.skip('no workspace to anchor the FK'); return; }

  const requester = `concurrency-test-${randomUUID()}`;
  const CAP = 100, AMT = 60, N = 8; // each fits (60<=100); any two exceed the cap
  const g = (await admin.query(
    `INSERT INTO workspace.action_grant
       (id,workspace_id,requester_id,connector_kind,action_name,verb,granted_by,authorized_by,
        source,amount_cap,window_cap,window_kind,window_started,consumed,currency,payee_match)
     VALUES (gen_random_uuid(),$1,$2,'qonto','request','write',$2,$2,'signed',$3,$3,'week',now(),0,'EUR',
             '{"mode":"allowlist","payees":["P"]}'::jsonb) RETURNING id`,
    [ws, requester, CAP],
  )).rows[0].id as string;

  try {
    // a holder lock forces all N to gate-read the SAME stale consumed=0 before any
    // commit — turning the narrow production race window into a deterministic 100%.
    const holder = new pg.Client({ connectionString: SUPER_URL });
    await holder.connect();
    await holder.query('BEGIN');
    await holder.query('SELECT consumed FROM workspace.action_grant WHERE id=$1 FOR UPDATE', [g]);

    const conns = await Promise.all(Array.from({ length: N }, async () => {
      const c = new pg.Client({ connectionString: SUPER_URL }); await c.connect(); return c;
    }));
    const fired = conns.map((c, i) =>
      c.query(CONSUME, [g, ws, AMT, `cc-${i}`, 'EUR', 'P', 'P', null]).then((r) => r.rows.length > 0).catch(() => false));
    await new Promise((r) => setTimeout(r, 600)); // let all N block on the upd
    await holder.query('COMMIT');
    await holder.end();
    const succeeded = (await Promise.all(fired)).filter(Boolean).length;
    for (const c of conns) await c.end();

    const consumed = Number((await admin.query('SELECT consumed FROM workspace.action_grant WHERE id=$1', [g])).rows[0].consumed);

    // THE invariant: cumulative consumed can never exceed the cap, no matter the
    // concurrency. Exactly one 60 fits under a cap of 100.
    assert.ok(consumed <= CAP, `OVERSPEND: consumed ${consumed} > cap ${CAP} (${succeeded} concurrent dispatches breached it)`);
    assert.equal(consumed, AMT, `expected exactly one consume to win (consumed ${AMT}), got ${consumed}`);
    assert.equal(succeeded, 1, `expected exactly one dispatch to succeed, got ${succeeded}`);
  } finally {
    await admin.query('DELETE FROM workspace.grant_debit WHERE grant_id=$1', [g]);
    await admin.query('DELETE FROM workspace.grant_dispatch WHERE grant_id=$1', [g]);
    await admin.query('DELETE FROM workspace.action_grant WHERE id=$1', [g]);
    await admin.end();
  }
});
