#!/usr/bin/env tsx
// S2 (COGNITIVE-PRIMITIVES-AUDIT §4.3) — repo.supersede persistence + audit lineage.
//
// Proves: supersede(ws, oldId, newArgs) inserts the new row LIVE and soft-deletes the old in one txn
// (status='superseded', superseded_by=new.id, superseded_at set); search returns only the new
// (active) row; the old survives as an audit trail. Requires migration 192. Real PG (:15432).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Database } from '@nomik/platform';
import { PostgresKnowledgeRepository } from '../src/modules/knowledge/infrastructure/PostgresKnowledgeRepository';
import { syntheticEmbed } from '../src/modules/knowledge/eval/embed';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const URL = process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://agentworkspace:${process.env.SUPERUSER_PASSWORD || 'postgres'}@${HOST}:${PG_PORT}/${DB}`;
const TAG = 'test:supersede';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
function uuid(label: string): string {
  const h = crypto.createHash('sha256').update(`supersede-${label}`).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16),
    ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.slice(18, 20), h.slice(20, 32)].join('-');
}
const AGENT = uuid('agent');
const state: { ready: boolean; reason?: string; db?: any; ws?: string } = { ready: false };

before(async () => {
  // Paths that do NOT hand the Database to `state.db` must close it, or the open
  // pool keeps the event loop alive and the SKIP path hangs the process.
  let db: any;
  try {
    db = new Database({ url: URL }, logger);
    const col = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='workspace' AND table_name='knowledge_item' AND column_name='superseded_by'`);
    if (!col.rows?.length) { state.reason = 'migration 192 not applied (no knowledge_item.superseded_by)'; return; }
    const r = await db.query('SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 1');
    if (!r.rows?.length) { state.reason = 'no workspace (run full-reset/seed-qa)'; return; }
    state.db = db; state.ws = r.rows[0].id;
    await db.runInWorkspace({ workspaceId: state.ws }, async () => {
      await db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [state.ws, JSON.stringify([TAG])]);
    });
    state.ready = true;
  } catch (e: any) { state.reason = `setup failed: ${e?.message}`; }
  finally { if (!state.db) { try { await db?.close?.(); } catch { /* best-effort */ } } }
});

after(async () => {
  if (state.db && state.ws) {
    try {
      await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
        await state.db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [state.ws, JSON.stringify([TAG])]);
      });
    } catch { /* best-effort */ }
    await state.db.close?.();
  }
});

test('supersede: new row live, old soft-deleted with lineage, search sees only the new one', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  const emb = syntheticEmbed('the helios rate limit override is nine thousand rpm on ingestion');
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const old = await repo.insert({ workspaceId: state.ws, type: 'learning', scope: 'agent', agentId: AGENT, title: 'rate limit', body: 'helios override is 9000 rpm', tags: [TAG], embedding: emb, createdByPrincipalId: null });
    const created = await repo.supersede(state.ws, old.id, { workspaceId: state.ws, type: 'learning', scope: 'agent', agentId: AGENT, title: 'rate limit', body: 'helios override is 9000 rpm (confirmed, ingestion only)', tags: [TAG], embedding: emb, createdByPrincipalId: null });

    assert.notEqual(created.id, old.id, 'supersede creates a NEW row');

    const rows = await state.db.query('SELECT id, status, superseded_by, superseded_at FROM workspace.knowledge_item WHERE id = ANY($1::uuid[]) ORDER BY created_at', [[old.id, created.id]]);
    const oldRow = rows.rows.find((r: any) => r.id === old.id);
    const newRow = rows.rows.find((r: any) => r.id === created.id);
    assert.equal(newRow.status, 'active', 'new row is active');
    assert.equal(oldRow.status, 'superseded', 'old row soft-deleted to superseded');
    assert.equal(oldRow.superseded_by, created.id, 'old.superseded_by = new.id (audit lineage)');
    assert.ok(oldRow.superseded_at, 'superseded_at stamped');

    // Search (status='active' only) must return the new row and NOT the superseded one.
    const hits = await repo.keywordSearch('helios override ingestion rpm', 50, undefined, { scope: 'private', agentId: AGENT });
    const ids = new Set(hits.map((h) => h.item.id));
    assert.ok(ids.has(created.id), 'search returns the live row');
    assert.ok(!ids.has(old.id), 'search does NOT return the superseded row');
  });
});
