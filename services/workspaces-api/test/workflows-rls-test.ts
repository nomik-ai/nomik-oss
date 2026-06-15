#!/usr/bin/env tsx
// WS-WORKFLOWS Phase 0 — cross-tenant RLS isolation CI gate.
//
// Proves that all 4 workflow tables (workflow / workflow_version /
// workflow_run / workflow_step_run) enforce FORCE RLS predicate on
// app.current_workspace — i.e. a session bound to workspace B can never
// read a workflow / run / step belonging to workspace A, even though the
// rows are sitting right there in the same schema.
//
// D50 lock: the app role is NOSUPERUSER NOBYPASSRLS. We exercise via the
// `rls_tester` role (set up by 110_notification_grants + 111 back-fill);
// migrations 080/120 grant rls_tester SELECT/INSERT/UPDATE/DELETE on every
// RLS-forced table, and the existing test:isolation gate proves the role
// is present in dev/CI environments.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:rls-workflows
//
// Structure: preflight + seed run in a `before()` hook (NOT top-level await —
// that fails esbuild's cjs transform and silently no-ops the whole file); each
// test guards on the `ready` flag with t.skip(). Mirrors workflows-runner-test.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import crypto from 'node:crypto';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const APP_USER = process.env.POSTGRES_USER || 'agentworkspace';
const APP_PASSWORD = process.env.POSTGRES_PASSWORD || 'postgres';

const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://${APP_USER}:${APP_PASSWORD}@${HOST}:${PG_PORT}/${DB}`;

const TESTER_URL =
  process.env.RLS_TESTER_DATABASE_URL ||
  `postgresql://rls_tester:${process.env.RLS_TESTER_PASSWORD || 'rls_tester'}@${HOST}:${PG_PORT}/${DB}`;

function genWorkspaceUuid(label: string): string {
  const h = crypto.createHash('sha256').update(`wf-rls-test-${label}`).digest();
  const b = Buffer.from(h.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

const WS_A = genWorkspaceUuid('A');
const WS_B = genWorkspaceUuid('B');

async function withSuper<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: SUPER_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function withTester<T>(workspaceId: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: TESTER_URL });
  await c.connect();
  try {
    await c.query(`SELECT set_config('app.current_workspace', $1, false)`, [workspaceId]);
    return await fn(c);
  } finally {
    await c.end();
  }
}

async function preflight(): Promise<{ ok: boolean; reason?: string }> {
  try {
    const r = await withSuper(async (c) => {
      const role = await c.query(`SELECT 1 FROM pg_roles WHERE rolname = 'rls_tester'`);
      const tbl = await c.query(`SELECT 1 FROM pg_tables WHERE schemaname = 'workspace' AND tablename = 'workflow'`);
      return { role: role.rowCount ?? 0, tbl: tbl.rowCount ?? 0 };
    });
    if (!r.role) return { ok: false, reason: 'rls_tester role missing — run ./scripts/dev/bootstrap-dev.sh' };
    if (!r.tbl) return { ok: false, reason: 'workspace.workflow table missing — run pnpm migrate' };
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `Postgres unreachable at ${HOST}:${PG_PORT} — ${(err as Error).message}` };
  }
}

async function seedWorkspaces(): Promise<void> {
  await withSuper(async (c) => {
    // Schema USAGE for the probe role — same self-grant the platform isolation
    // gate (rls-negative-test.mjs) performs: CI provisions rls_tester with
    // CONNECT only, and the migrations grant table DML but not schema USAGE.
    await c.query(`GRANT USAGE ON SCHEMA workspace TO rls_tester`);
    // Ensure parent rows exist (FK target). Idempotent on conflict.
    // workspaces.owner_id is NOT NULL → auth.users, so seed one fixture user
    // to own both test workspaces.
    const owner = await c.query<{ id: string }>(
      `INSERT INTO auth.users (email, display_name, password_hash)
       VALUES ('wf-rls-owner@test.local', 'WF RLS Owner', 'x')
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`,
    );
    for (const id of [WS_A, WS_B]) {
      await c.query(
        `INSERT INTO workspace.workspaces (id, name, owner_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [id, `wf-rls-${id.slice(0, 8)}`, owner.rows[0].id],
      );
    }
  });
}

async function cleanup(): Promise<void> {
  await withSuper(async (c) => {
    // ON DELETE CASCADE on workspaces wipes the workflow tables too.
    await c.query(`DELETE FROM workspace.workspaces WHERE id = ANY($1)`, [[WS_A, WS_B]]);
  });
}

// ── Run ────────────────────────────────────────────────────────────────────

let ready = false;
let skipReason = '';

before(async () => {
  const pre = await preflight();
  if (!pre.ok) { skipReason = pre.reason ?? 'preflight failed'; return; }
  await seedWorkspaces();
  ready = true;
});

after(async () => {
  if (ready) await cleanup();
});

test('workflow rows in A are invisible to B (and vice versa)', async (t) => {
  if (!ready) return t.skip(skipReason);

  const ID_A = 'wf_rls_a';
  const ID_B = 'wf_rls_b';

  // Insert under A.
  await withTester(WS_A, async (c) => {
    await c.query(
      `INSERT INTO workspace.workflow
         (id, workspace_id, name, current_version, visibility, durability,
          trigger_kind, trigger_config, author_kind, author_id)
       VALUES ($1, $2, 'A-only', 1, 'private', 'standard',
               'manual', '{"kind":"manual"}'::jsonb, 'human', 'user-a')`,
      [ID_A, WS_A],
    );
    await c.query(
      `INSERT INTO workspace.workflow_version
         (workflow_id, version, workspace_id, spec, spec_hash, created_by)
       VALUES ($1, 1, $2, '{}'::jsonb, 'h-a', 'user-a')`,
      [ID_A, WS_A],
    );
  });

  // Insert under B.
  await withTester(WS_B, async (c) => {
    await c.query(
      `INSERT INTO workspace.workflow
         (id, workspace_id, name, current_version, visibility, durability,
          trigger_kind, trigger_config, author_kind, author_id)
       VALUES ($1, $2, 'B-only', 1, 'private', 'standard',
               'manual', '{"kind":"manual"}'::jsonb, 'human', 'user-b')`,
      [ID_B, WS_B],
    );
  });

  // From A, B's workflow is invisible.
  const fromA = await withTester(WS_A, async (c) => {
    const r = await c.query(`SELECT id FROM workspace.workflow ORDER BY id`);
    return r.rows.map((row: { id: string }) => row.id);
  });
  assert.deepEqual(fromA, [ID_A], `A's session must only see A's workflow, got ${JSON.stringify(fromA)}`);

  // From B, A's workflow is invisible.
  const fromB = await withTester(WS_B, async (c) => {
    const r = await c.query(`SELECT id FROM workspace.workflow ORDER BY id`);
    return r.rows.map((row: { id: string }) => row.id);
  });
  assert.deepEqual(fromB, [ID_B], `B's session must only see B's workflow, got ${JSON.stringify(fromB)}`);

  // From A, B's version row is invisible.
  const verFromA = await withTester(WS_A, async (c) => {
    const r = await c.query(`SELECT workflow_id FROM workspace.workflow_version`);
    return r.rows.map((row: { workflow_id: string }) => row.workflow_id);
  });
  assert.deepEqual(verFromA, [ID_A]);
});

test('inserting with a workspace_id ≠ the bound session is blocked by WITH CHECK', async (t) => {
  if (!ready) return t.skip(skipReason);
  await assert.rejects(
    withTester(WS_A, async (c) => {
      await c.query(
        `INSERT INTO workspace.workflow
           (id, workspace_id, name, current_version, visibility, durability,
            trigger_kind, trigger_config, author_kind, author_id)
         VALUES ('wf_cross', $1, 'cross-attempt', 1, 'private', 'standard',
                 'manual', '{"kind":"manual"}'::jsonb, 'human', 'user-x')`,
        [WS_B],
      );
    }),
    /row-level security|new row violates|policy/i,
    'WITH CHECK should reject a write that names another workspace',
  );
});

test('runs + step_runs are workspace-isolated end-to-end', async (t) => {
  if (!ready) return t.skip(skipReason);

  const ID_A = 'wf_run_a';
  const RUN_A = 'wfr_runa';
  await withTester(WS_A, async (c) => {
    await c.query(
      `INSERT INTO workspace.workflow
         (id, workspace_id, name, current_version, visibility, durability,
          trigger_kind, trigger_config, author_kind, author_id)
       VALUES ($1, $2, 'A-only', 1, 'private', 'standard',
               'manual', '{"kind":"manual"}'::jsonb, 'human', 'user-a')
       ON CONFLICT (id) DO NOTHING`,
      [ID_A, WS_A],
    );
    await c.query(
      `INSERT INTO workspace.workflow_version
         (workflow_id, version, workspace_id, spec, spec_hash, created_by)
       VALUES ($1, 1, $2, '{}'::jsonb, 'h-a', 'user-a')
       ON CONFLICT DO NOTHING`,
      [ID_A, WS_A],
    );
    await c.query(
      `INSERT INTO workspace.workflow_run
         (id, workspace_id, workflow_id, version, status, trigger_source)
       VALUES ($1, $2, $3, 1, 'pending', 'manual:test')`,
      [RUN_A, WS_A, ID_A],
    );
    await c.query(
      `INSERT INTO workspace.workflow_step_run
         (workspace_id, run_id, step_id, kind, status)
       VALUES ($1, $2, 's1', 'transform', 'success')`,
      [WS_A, RUN_A],
    );
  });

  const runsFromB = await withTester(WS_B, async (c) => {
    const r = await c.query(`SELECT id FROM workspace.workflow_run`);
    return r.rowCount ?? 0;
  });
  assert.equal(runsFromB, 0, 'B cannot see runs that belong to A');

  const stepsFromB = await withTester(WS_B, async (c) => {
    const r = await c.query(`SELECT id FROM workspace.workflow_step_run`);
    return r.rowCount ?? 0;
  });
  assert.equal(stepsFromB, 0, 'B cannot see step_runs that belong to A');
});
