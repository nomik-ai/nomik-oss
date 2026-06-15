// MONEY-INTEGRITY: a mandate spend is reserve-BEFORE-execute, so a hard crash
// between the reservation commit and the payment handler leaks the reservation
// (budget consumed, no payment, no auto-reverse — auto-reverse is unsafe because
// a leak is indistinguishable from a real payment). The reconciler makes
// completion OBSERVABLE: the dispatcher CONFIRMS on success; a sweep FLAGS
// reservations that never confirm past a threshold, once, for operator review.
//
// This validates the flag SQL directly against hand-inserted rows (raw pg — the
// pooled Database/runInWorkspace path can't deterministically exercise it) + a
// static guard that the dispatcher confirms and the sweep flags.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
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

// The EXACT flagStaleReservations CTE — keep in lock-step with the repo.
const FLAG = `WITH stale AS (
  UPDATE workspace.grant_dispatch d SET flagged_at = now()
   WHERE d.confirmed_at IS NULL AND d.flagged_at IS NULL
     AND d.created_at < now() - make_interval(secs => $1::int)
     AND d.grant_id = $2
  RETURNING d.grant_id, d.dispatch_id, d.created_at
)
SELECT s.dispatch_id, db.amount, db.payee, db.connector_kind, g.requester_id
  FROM stale s JOIN workspace.action_grant g ON g.id = s.grant_id
  LEFT JOIN workspace.grant_debit db
         ON db.grant_id = s.grant_id AND db.dispatch_id = s.dispatch_id AND db.amount > 0`;

async function reachable(): Promise<boolean> {
  const c = new pg.Client({ connectionString: SUPER_URL });
  try { await c.connect(); await c.end(); return true; } catch { return false; }
}

test('sweep flags only the UNCONFIRMED stale reservation, with detail, once', async (t) => {
  if (!(await reachable())) { t.skip('no database reachable'); return; }
  const c = new pg.Client({ connectionString: SUPER_URL });
  await c.connect();
  const ws = (await c.query(`SELECT id FROM workspace.workspaces LIMIT 1`)).rows[0]?.id as string | undefined;
  if (!ws) { await c.end(); t.skip('no workspace to anchor the FK'); return; }

  const g = (await c.query(
    `INSERT INTO workspace.action_grant (id,workspace_id,requester_id,connector_kind,action_name,verb,granted_by,authorized_by,source,amount_cap,window_cap,window_kind,window_started,consumed,currency,payee_match)
     VALUES (gen_random_uuid(),$1,'recon-test','qonto','request','write','recon-test','recon-test','signed',200,500,'week',now(),140,'EUR','{"mode":"allowlist","payees":["P"]}'::jsonb) RETURNING id`,
    [ws],
  )).rows[0].id as string;
  try {
    // d1 confirmed (real payment), d2 unconfirmed (crash-leak), both aged 10 min
    await c.query(`INSERT INTO workspace.grant_dispatch (workspace_id,grant_id,dispatch_id,created_at,confirmed_at) VALUES ($1,$2,'d1',now()-interval '10 min',now())`, [ws, g]);
    await c.query(`INSERT INTO workspace.grant_dispatch (workspace_id,grant_id,dispatch_id,created_at,confirmed_at) VALUES ($1,$2,'d2',now()-interval '10 min',NULL)`, [ws, g]);
    await c.query(`INSERT INTO workspace.grant_debit (workspace_id,grant_id,amount,currency,payee,connector_kind,action_name,dispatch_id,window_anchor) VALUES ($1,$2,60,'EUR','Free Pro','qonto','request','d2',now())`, [ws, g]);

    const first = await c.query(FLAG, [300, g]);
    assert.equal(first.rows.length, 1, 'exactly one stale reservation flagged');
    assert.equal(first.rows[0].dispatch_id, 'd2', 'flags the UNCONFIRMED dispatch, not the confirmed one');
    assert.equal(Number(first.rows[0].amount), 60, 'carries the reserved amount for the alert');
    assert.equal(first.rows[0].payee, 'Free Pro', 'carries the payee');
    assert.equal(first.rows[0].connector_kind, 'qonto', 'carries the connector');

    const second = await c.query(FLAG, [300, g]);
    assert.equal(second.rows.length, 0, 'flag-once: a flagged reservation is not re-surfaced (no operator spam)');

    // a too-young unconfirmed reservation is NOT flagged
    await c.query(`INSERT INTO workspace.grant_dispatch (workspace_id,grant_id,dispatch_id,created_at,confirmed_at) VALUES ($1,$2,'d3',now(),NULL)`, [ws, g]);
    const fresh = await c.query(FLAG, [300, g]);
    assert.equal(fresh.rows.length, 0, 'an in-flight (young) reservation is not flagged as stale');
  } finally {
    await c.query('DELETE FROM workspace.grant_debit WHERE grant_id=$1', [g]);
    await c.query('DELETE FROM workspace.grant_dispatch WHERE grant_id=$1', [g]);
    await c.query('DELETE FROM workspace.action_grant WHERE id=$1', [g]);
    await c.end();
  }
});

test('the dispatcher CONFIRMS the reservation and the sweep FLAGS stale ones (wiring guard)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const dispatcher = readFileSync(join(here, '../../src/modules/connectors/actionDispatcher.ts'), 'utf8');
  assert.match(dispatcher, /confirmDispatch\(/, 'the dispatcher must confirm the mandate reservation after the handler succeeds');
  const sweep = readFileSync(join(here, '../../src/modules/approvals/ApprovalSweepScheduler.ts'), 'utf8');
  assert.match(sweep, /flagStaleReservations\(/, 'the sweep must flag stale unconfirmed reservations');
  const repo = readFileSync(join(here, '../../src/modules/approvals/ActionGrantRepository.ts'), 'utf8');
  // the flag must NOT auto-reverse — it only stamps flagged_at + returns detail
  const flag = repo.slice(repo.indexOf('async flagStaleReservations'), repo.indexOf('async listDebits'));
  assert.doesNotMatch(flag, /UPDATE workspace\.action_grant|GREATEST\(0, consumed/, 'flagStaleReservations must NOT auto-reverse (a leak is indistinguishable from a real payment)');
});

test('the operational endpoints wire the money surfaces (payments / needs-attention / resolve)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const ctrl = readFileSync(join(here, '../../src/modules/connectors/ConnectorsController.ts'), 'utf8');
  // Payments feed + needs-attention list + resolve(confirm|reverse) for the workspace-web Grants view.
  assert.match(ctrl, /async listPayments\(/, 'a Payments feed endpoint must exist');
  assert.match(ctrl, /async listStaleReservations\(/, 'a needs-attention (stale reservations) endpoint must exist');
  const resolve = ctrl.slice(ctrl.indexOf('async resolveStaleReservation'), ctrl.indexOf('private async principalDisplayNames'));
  assert.match(resolve, /confirmDispatch\(/, 'resolve(confirm) keeps the spend via confirmDispatch');
  assert.match(resolve, /reverseConsume\(/, 'resolve(reverse) refunds the budget via reverseConsume');
  const routes = readFileSync(join(here, '../../src/modules/connectors/connectorRoutes.ts'), 'utf8');
  // resolve frees money → must be human-only
  assert.match(routes, /reservations\/:dispatchId\/resolve[\s\S]*?humanOnly/, 'the resolve route must be humanOnly (reversing frees money)');
});
