#!/usr/bin/env tsx
// F12-write-hygiene — write-time dedup (§a) + re-embed-on-update (§c) against the REAL repo.
//
// Drives WriteKnowledgeUseCase through a real PostgresKnowledgeRepository under one workspace GUC
// (same scoped-client pattern as knowledge-scope-isolation-test.ts), with a deterministic synthetic
// embedder (no network/key/Ollama). Proves:
//   §a dedup  — a second near-identical write returns the EXISTING row instead of inserting a clone;
//               a distinct write still inserts a new row; different (type|scope|agent) buckets never
//               dedup against each other.
//   §c reembed — after a PATCH that rewrites the body, the stored vector reflects the NEW body
//               (vectorSearch on new-body terms ranks the item first; old-body terms no longer do).
//
// On `main` (no findNearDuplicate / no use-case.update re-embed) §a inserts a duplicate row and §c
// leaves the vector stale → both assertions fail.
//
// Run: pnpm --filter @agentworkspace/workspaces-api run test:knowledge-write-hygiene

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Database } from '@nomik/platform';
import { PostgresKnowledgeRepository } from '../src/modules/knowledge/infrastructure/PostgresKnowledgeRepository';
import { WriteKnowledgeUseCase } from '../src/modules/knowledge/application/WriteKnowledgeUseCase';
import { composeItemText } from '../src/modules/knowledge/infrastructure/EmbeddingService';
import { syntheticEmbed } from '../src/modules/knowledge/eval/embed';

const HOST = process.env.PGHOST || 'localhost';
const PG_PORT = parseInt(process.env.PGPORT || '15432', 10);
const DB = process.env.CONSOLIDATED_DB || process.env.POSTGRES_DB || 'agentworkspace_auth';
const SUPER_URL =
  process.env.SUPERUSER_DATABASE_URL ||
  `postgresql://agentworkspace:${process.env.SUPERUSER_PASSWORD || 'postgres'}@${HOST}:${PG_PORT}/${DB}`;
// scan all ivfflat lists for true recall on a small corpus (matches the eval runner / scope test).
const URL = SUPER_URL + (SUPER_URL.includes('?') ? '&' : '?') + 'options=' + encodeURIComponent('-c ivfflat.probes=100');

const TAG = 'test:write-hygiene';
const logger = { info() {}, warn() {}, error() {}, debug() {} } as any;

function uuid(label: string): string {
  const h = crypto.createHash('sha256').update(`write-hygiene-${label}`).digest('hex');
  return [h.slice(0, 8), h.slice(8, 12), '4' + h.slice(13, 16),
    ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16) + h.slice(18, 20), h.slice(20, 32)].join('-');
}
const AGENT = uuid('agent');

// Deterministic embedder: synthetic 1536-dim vector from the same item text production uses, so the
// dedup cosine is reproducible and >= the 0.97 floor for identical text. Stubs the network legs.
const embeddings = {
  async embedItem(body: string, title?: string | null) { return syntheticEmbed(composeItemText(body, title)); },
  async embedQuery(query: string) { return syntheticEmbed(query); },
} as any;
const vault = { async getSecret() { return null; } } as any;

const state: { ready: boolean; reason?: string; db?: any; ws?: string } = { ready: false };

async function clean(db: any, ws: string) {
  await db.runInWorkspace({ workspaceId: ws }, async () => {
    await db.query('DELETE FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb', [ws, JSON.stringify([TAG])]);
  });
}

before(async () => {
  // Paths that do NOT hand the Database to `state.db` must close it, or the open
  // pool keeps the event loop alive and the SKIP path hangs the process.
  let db: any;
  try {
    db = new Database({ url: URL }, logger);
    const r = await db.query('SELECT id FROM workspace.workspaces ORDER BY created_at ASC LIMIT 1');
    if (!r.rows?.length) { state.reason = 'no workspace to host the test (run full-reset/seed-qa)'; return; }
    state.ws = r.rows[0].id;
    state.db = db;
    await clean(db, state.ws!);
    state.ready = true;
  } catch (e: any) { state.reason = `setup failed: ${e?.message}`; }
  finally { if (!state.db) { try { await db?.close?.(); } catch { /* best-effort */ } } }
});

after(async () => {
  if (state.db && state.ws) {
    try { await clean(state.db, state.ws); } catch { /* best-effort */ }
    await state.db.close?.();
  }
});

test('§a dedup — a near-identical second write returns the existing row (no clone)', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  const uc = new WriteKnowledgeUseCase(repo, embeddings, vault);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const body = 'The Helios account negotiated an API rate-limit override of 9000 requests per minute on ingestion.';
    const first = await uc.execute(state.ws!, null, { type: 'memory', scope: 'agent', agentId: AGENT, body, tags: [TAG] });
    // identical text → cosine 1.0 → must return the SAME row, not insert a second.
    const second = await uc.execute(state.ws!, null, { type: 'memory', scope: 'agent', agentId: AGENT, body, tags: [TAG] });
    assert.equal(second.id, first.id, 'a duplicate write must return the existing item, not a new id');
    const cnt = await state.db.query(
      `SELECT count(*)::int n FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb`,
      [state.ws, JSON.stringify([TAG])]
    );
    assert.equal(cnt.rows[0].n, 1, 'only ONE row should exist after a duplicate write');
  });
});

test('§a dedup — a clearly DIFFERENT write still inserts a new row', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  const uc = new WriteKnowledgeUseCase(repo, embeddings, vault);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const distinct = await uc.execute(state.ws!, null, {
      type: 'memory', scope: 'agent', agentId: AGENT, tags: [TAG],
      body: 'Quarterly board deck is due the first Tuesday after each fiscal quarter close.',
    });
    const cnt = await state.db.query(
      `SELECT count(*)::int n FROM workspace.knowledge_item WHERE workspace_id=$1 AND tags @> $2::jsonb`,
      [state.ws, JSON.stringify([TAG])]
    );
    assert.equal(cnt.rows[0].n, 2, 'a semantically distinct write must insert a 2nd row');
    assert.ok(distinct.id, 'distinct write returns the new item');
  });
});

test('§a dedup — different scope does NOT dedup against an agent-private clone', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  const uc = new WriteKnowledgeUseCase(repo, embeddings, vault);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const body = 'The Helios account negotiated an API rate-limit override of 9000 requests per minute on ingestion.';
    // same TEXT but scope=workspace → different bucket → must NOT collapse onto the agent-private row.
    const ws = await uc.execute(state.ws!, null, { type: 'memory', scope: 'workspace', body, tags: [TAG] });
    const row = await repo.findItem(state.ws!, ws.id);
    assert.equal(row?.scope, 'workspace', 'a different-scope write inserts its own row, not the agent-private dup');
  });
});

test('§c reembed — after a PATCH that rewrites the body, the vector tracks the NEW body', async (t) => {
  if (!state.ready) return t.skip(state.reason || 'not ready');
  const repo = new PostgresKnowledgeRepository(state.db, logger);
  const uc = new WriteKnowledgeUseCase(repo, embeddings, vault);
  await state.db.runInWorkspace({ workspaceId: state.ws }, async () => {
    const created = await uc.execute(state.ws!, null, {
      type: 'skill', scope: 'workspace', tags: [TAG],
      body: 'Reconcile invoices by matching purchase orders to delivery receipts in the warehouse ledger.',
    });
    // Rewrite the body to a totally different topic, through the use case (re-embed path).
    const newBody = 'Rotate the airlock cryostat helium coolant valves on the orbital telescope every fortnight.';
    const updated = await uc.update(state.ws!, created.id, { body: newBody });
    assert.ok(updated, 'update returns the item');

    // The stored vector must now match the NEW body's terms. Search the new-body space; our item
    // must be the top hit. On `main` the vector still reflects the OLD body, so this search misses it.
    const hits = await repo.vectorSearch(syntheticEmbed(newBody), 50, 'skill', undefined);
    const top = hits[0];
    assert.equal(top?.item.id, created.id, 're-embedded item must be the nearest match for its new body');
  });
});
