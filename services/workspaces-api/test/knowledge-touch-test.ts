#!/usr/bin/env tsx
// S3 — repo.touchAccessed persistence. A recall bumps recency (last_accessed_at) + frequency
// (access_count) so the decay blend keeps warm what's actually used. Real PG (:15432); needs mig 193.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Database } from '@nomik/platform';
import { PostgresKnowledgeRepository } from '../src/modules/knowledge/infrastructure/PostgresKnowledgeRepository';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const URL = process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://agentworkspace:${process.env.SUPERUSER_PASSWORD || 'postgres'}@${HOST}:${PG_PORT}/${DB}`;
const TAG = 'test:touch';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;
const AGENT = (() => { const h = crypto.createHash('sha256').update('touch-agent').digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16), ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.slice(18, 20), h.slice(20, 32)].join('-'); })();
const state: { ready: boolean; reason?: string; db?: any; ws?: string } = { ready: false };

before(async () => {
  // Paths that do NOT hand the Database to `state.db` must close it, or the open
  // pool keeps the event loop alive and the SKIP path hangs the process.
  let db: any;
  try {
    db = new Database({ url: URL }, logger);
    const col = await db.query(`SELECT 1 FROM information_schema.columns WHERE table_schema='workspace' AND table_name='knowledge_item' AND column_name='access_count'`);
    if (!col.rows?.length) { state.reason = 'migration 193 not applied (no knowledge_item.access_count)'; return; }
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
    try { await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
      await state.db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [state.ws, JSON.stringify([TAG])]);
    }); } catch { /* best-effort */ }
    await state.db.close?.();
  }
});

test('touchAccessed bumps access_count + advances last_accessed_at', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const item = await repo.insert({ workspaceId: state.ws, type: 'memory', scope: 'agent', agentId: AGENT, title: 't', body: 'touch me', tags: [TAG], embedding: null, createdByPrincipalId: null });
    assert.equal(item.accessCount, 0, 'fresh row starts at access_count 0');

    await repo.touchAccessed(state.ws, [item.id]);
    await repo.touchAccessed(state.ws, [item.id]);

    const after = await repo.findItem(state.ws, item.id);
    assert.equal(after!.accessCount, 2, 'two touches → access_count 2');
    assert.ok(after!.lastAccessedAt && item.lastAccessedAt && after!.lastAccessedAt >= item.lastAccessedAt, 'last_accessed_at advanced');
  });
});
